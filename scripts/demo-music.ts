// Generates background music for the demo video from its asciinema recording,
// so that the music follows what happens on screen: a new section at each
// scene caption (with a riser before it and an impact on it), a bell at each
// command, a sparkle as long as its output, a cut at Ctrl+C, a dissonance when
// a command fails and a descending line while the services stop. The music is
// synthesized here, so it needs no licence and changes with the recording.
//
//   bun scripts/demo-music.ts
//
// Options:
//   --cast build/video/demo.cast        recording made with scripts/demo.exp
//   --video build/video/demo.mp4        video that agg rendered from it
//   --out build/video/demo-music.mp4    copy of the video with the music
//   --idle-limit 3                      agg's --idle-time-limit for that video
//   --seed 7                            changes the melody of the bells
import { parseArgs } from "node:util"

const { values: options } = parseArgs({
  options: {
    cast: { type: "string", default: "build/video/demo.cast" },
    video: { type: "string", default: "build/video/demo.mp4" },
    out: { type: "string", default: "build/video/demo-music.mp4" },
    "idle-limit": { type: "string", default: "3" },
    seed: { type: "string", default: "7" }
  }
})
process.chdir(new URL("..", import.meta.url).pathname)

// ---------------------------------------------------------------------------
// The recording: what happens and when, on the video's timeline

type Command = { readonly time: number; readonly text: string; readonly lines: number; readonly failed: boolean }

const readRecording = async (path: string, idleLimit: number) => {
  const rows = (await Bun.file(path).text()).trim().split("\n").slice(1)
  let text = ""
  const times: number[] = []
  let time = 0
  for (const row of rows) {
    const [gap, kind, data] = JSON.parse(row) as [number, string, string]
    // agg shortens every pause to the idle limit; asciicast v3 stores intervals.
    time += Math.min(gap, idleLimit)
    if (kind !== "o") continue
    text += data
    for (let i = 0; i < data.length; i++) times.push(time)
  }
  const at = (index: number) => times[index] ?? time
  const scenes = [...text.matchAll(/▌ ([^\x1b\r\n]+)/g)].map(m => ({ time: at(m.index), title: m[1] ?? "" }))
  // Readline echoes Enter as \r\r\r\r\n; scene() sends an empty one to redraw the prompt.
  const commands: Command[] = [...text.matchAll(/# \x1b\[\d+G([^\r\n\x1b]*)\r\r\r\r\n/g)].flatMap(m => {
    const command = (m[1] ?? "").trim()
    if (command === "") return []
    const start = m.index + m[0].length
    const end = text.indexOf("\x1b[1G", start)
    const output = text.slice(start, end === -1 ? undefined : end)
    const lines = output.match(/\n/g)?.length ?? 0
    // The shell prints failures as plain text (src/shell.ts errorText): a system
    // error code, or "command: message" such as `filter: no field "rss"`.
    const first = output.trim().split(/[\r\n]+/)[0] ?? ""
    const message = first.replace(/^[\w-]+: /, "")
    const failed = lines <= 2 && (/^(E[A-Z]{2,}|\w*Error)\b/.test(first) ||
      /^(no |not |unknown|invalid|cannot|too many|must |unterminated|returns no)/i.test(message))
    return [{ time: at(start - 1), text: command, lines, failed }]
  })
  const interrupts = [...text.matchAll(/\^C/g)].map(m => at(m.index))
  const poweroff = commands.find(command => command.text === "poweroff")
  const stops = poweroff ? [...text.slice(times.indexOf(poweroff.time)).matchAll(/: (stopping|powering off)/g)].length : 0
  return { scenes, commands, interrupts, poweroff, stops, end: time }
}

// ---------------------------------------------------------------------------
// Synthesis

const rate = 48_000

const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const mtof = (midi: number) => 440 * 2 ** ((midi - 69) / 12)

class Bus {
  readonly l: Float32Array
  readonly r: Float32Array
  constructor(readonly length: number) {
    this.l = new Float32Array(length)
    this.r = new Float32Array(length)
  }
  add(i: number, l: number, r: number) {
    if (i < 0 || i >= this.length) return
    this.l[i]! += l
    this.r[i]! += r
  }
}

// Topology-preserving state variable filter (Zavalishin).
class Svf {
  private ic1 = 0
  private ic2 = 0
  low = 0
  band = 0
  high = 0
  run(x: number, cutoff: number, q = 0.7) {
    const g = Math.tan((Math.PI * Math.min(cutoff, rate * 0.45)) / rate)
    const k = 1 / q
    const a1 = 1 / (1 + g * (g + k))
    const a2 = g * a1
    const a3 = g * a2
    const v3 = x - this.ic2
    const v1 = a1 * this.ic1 + a2 * v3
    const v2 = this.ic2 + a2 * this.ic1 + a3 * v3
    this.ic1 = 2 * v1 - this.ic1
    this.ic2 = 2 * v2 - this.ic2
    this.low = v2
    this.band = v1
    this.high = x - k * v1 - v2
    return this
  }
}

// Band-limited sawtooth: the PolyBLEP correction removes most aliasing.
const blep = (phase: number, step: number) => {
  if (phase < step) {
    const t = phase / step
    return t + t - t * t - 1
  }
  if (phase > 1 - step) {
    const t = (phase - 1) / step
    return t * t + t + t + 1
  }
  return 0
}
const saw = (phase: number, step: number) => 2 * phase - 1 - blep(phase, step)

const panGains = (pan: number) => [Math.cos(((pan + 1) * Math.PI) / 4), Math.sin(((pan + 1) * Math.PI) / 4)] as const

const createMixer = (length: number) => {
  const buses = {
    tonal: new Bus(length), // pad, bass, arpeggio: pumped by the kick, ducked at Ctrl+C
    drums: new Bus(length), // ducked at Ctrl+C
    events: new Bus(length), // what happens on screen: never ducked
    reverb: new Bus(length),
    delay: new Bus(length)
  }
  const emit = (bus: Bus, i: number, l: number, r: number, reverb: number, delay: number) => {
    bus.add(i, l, r)
    if (reverb) buses.reverb.add(i, l * reverb, r * reverb)
    if (delay) buses.delay.add(i, l * delay, r * delay)
  }
  // A mono voice: sample(t) is called for each sample, in order, from t = 0.
  const voice = (bus: Bus, start: number, seconds: number, pan: number, reverb: number, delay: number, sample: (t: number) => number) => {
    const [gl, gr] = panGains(pan)
    const first = Math.round(start * rate)
    const count = Math.round(seconds * rate)
    for (let k = 0; k < count; k++) {
      const v = sample(k / rate)
      emit(bus, first + k, v * gl, v * gr, reverb, delay)
    }
  }
  return { buses, emit, voice }
}

type Mixer = ReturnType<typeof createMixer>

const instruments = (mixer: Mixer, random: () => number) => {
  const { buses, emit, voice } = mixer
  const noise = () => random() * 2 - 1

  // Three detuned saws per note, the middle one in both channels.
  const pad = (start: number, length: number, midi: number, gain: number, cutoffFrom: number, cutoffTo: number, attack: number) => {
    const release = 1.6
    const f = mtof(midi)
    const freqs = [f, f * 2 ** (9 / 1200), f * 2 ** (-9 / 1200)]
    const phases = freqs.map(() => random())
    const left = new Svf()
    const right = new Svf()
    const first = Math.round(start * rate)
    const count = Math.round((length + release) * rate)
    const lfo = random() * Math.PI * 2
    for (let k = 0; k < count; k++) {
      const t = k / rate
      const env = t < attack ? (t / attack) ** 2 : t < length ? 1 : Math.exp(-(t - length) * 3)
      const cutoff = (cutoffFrom + (cutoffTo - cutoffFrom) * Math.min(1, t / length)) * (1 + 0.2 * Math.sin(lfo + t * 0.9))
      const s = freqs.map((freq, j) => {
        const step = freq / rate
        const phase = (phases[j]! + step) % 1
        phases[j] = phase
        return saw(phase, step)
      })
      const l = left.run(s[0]! * 0.5 + s[1]!, cutoff).low
      const r = right.run(s[0]! * 0.5 + s[2]!, cutoff).low
      emit(buses.tonal, first + k, l * env * gain, r * env * gain, 0.4, 0)
    }
  }

  const bass = (start: number, length: number, midi: number, gain: number) => {
    const f = mtof(midi)
    let phase = 0
    voice(buses.tonal, start, length + 0.1, 0, 0, 0, t => {
      phase += f / rate
      const env = Math.min(1, t / 0.006) * (t < length ? 1 - 0.25 * Math.min(1, t / length) : Math.exp(-(t - length) * 40))
      const v = Math.sin(2 * Math.PI * phase) + 0.2 * Math.sin(4 * Math.PI * phase)
      return Math.tanh(v * 1.4) * env * gain
    })
  }

  // A plucked square wave whose filter closes quickly.
  const pluck = (start: number, midi: number, gain: number, pan: number) => {
    const step = mtof(midi) / rate
    let phase = 0
    const filter = new Svf()
    voice(buses.tonal, start, 0.5, pan, 0.25, 0.35, t => {
      phase = (phase + step) % 1
      const square = saw(phase, step) - saw((phase + 0.5) % 1, step)
      const v = filter.run(square, 400 + 3800 * Math.exp(-t * 16), 1.2).low
      return v * Math.min(1, t / 0.002) * Math.exp(-t * 9) * gain
    })
  }

  const kick = (start: number, gain: number) => {
    let phase = 0
    voice(buses.drums, start, 0.45, 0, 0, 0, t => {
      phase += (45 + 120 * Math.exp(-t * 28)) / rate
      const click = t < 0.003 ? noise() * 0.3 : 0
      return (Math.sin(2 * Math.PI * phase) * Math.exp(-t * 7) + click) * gain
    })
  }

  const hat = (start: number, gain: number) => {
    const filter = new Svf()
    voice(buses.drums, start, 0.08, 0.3, 0.08, 0, t => filter.run(noise(), 8000, 1).high * Math.exp(-t * 60) * gain)
  }

  const clap = (start: number, gain: number) => {
    const filter = new Svf()
    voice(buses.drums, start, 0.3, -0.1, 0.45, 0, t => {
      const bursts = t < 0.03 ? Math.exp(-(t % 0.01) * 300) : Math.exp(-(t - 0.03) * 18)
      return filter.run(noise(), 1300, 1.4).band * bursts * gain
    })
  }

  // Filtered noise that rises towards a scene caption.
  const riser = (end: number, length: number, gain: number) => {
    const filter = new Svf()
    voice(buses.events, end - length, length, 0, 0.35, 0, t => {
      const x = t / length
      return filter.run(noise(), 250 * 30 ** x, 2.5).band * x * x * gain
    })
  }

  // A low boom with a wash of noise: a scene starts.
  const impact = (start: number, gain: number) => {
    let phase = 0
    const filter = new Svf()
    voice(buses.events, start, 2.5, 0, 0.15, 0, t => {
      phase += (32 + 50 * Math.exp(-t * 9)) / rate
      const boom = Math.sin(2 * Math.PI * phase) * Math.exp(-t * 3.5)
      const wash = filter.run(noise(), 5000 * Math.exp(-t * 1.5) + 300).low * Math.exp(-t * 2.2) * 0.25
      return (boom + wash) * Math.min(1, t / 0.004) * gain
    })
  }

  // An FM bell: a command runs.
  const bell = (start: number, midi: number, gain: number, pan: number, decay = 5) => {
    const f = mtof(midi)
    let carrier = 0
    let modulator = 0
    voice(buses.events, start, 1.6, pan, 0.35, 0.4, t => {
      carrier += f / rate
      modulator += (f * 3.5) / rate
      const index = 2.2 * Math.exp(-t * 9)
      return Math.sin(2 * Math.PI * carrier + index * Math.sin(2 * Math.PI * modulator)) * Math.min(1, t / 0.002) * Math.exp(-t * decay) * gain
    })
  }

  const sparkle = (start: number, midi: number, gain: number, pan: number) => {
    const f = mtof(midi)
    let phase = 0
    voice(buses.events, start, 0.25, pan, 0.25, 0.3, t => {
      phase += f / rate
      return Math.sin(2 * Math.PI * phase) * Math.min(1, t / 0.002) * Math.exp(-t * 22) * gain
    })
  }

  // A falling sweep: Ctrl+C interrupts the command.
  const zap = (start: number, gain: number) => {
    let phase = 0
    voice(buses.events, start, 0.45, 0, 0.3, 0.2, t => {
      phase += (1800 * Math.exp(-t * 12) + 50) / rate
      const v = Math.sin(2 * Math.PI * phase)
      return Math.round(v * 6) / 6 * Math.exp(-t * 7) * gain
    })
  }

  // A distorted minor second that sags: a command failed.
  const dissonance = (start: number, gain: number) => {
    const notes = [57, 58, 64].map(mtof)
    const phases = notes.map(() => 0)
    const filter = new Svf()
    voice(buses.events, start, 1.2, 0, 0.35, 0.15, t => {
      const sag = 2 ** ((-60 * Math.min(1, t / 0.8)) / 1200)
      let v = 0
      notes.forEach((f, j) => {
        const step = (f * sag) / rate
        phases[j] = (phases[j]! + step) % 1
        v += saw(phases[j]!, step)
      })
      return filter.run(Math.tanh(v * 1.8), 1600).low * Math.min(1, t / 0.005) * Math.exp(-t * 3.2) * gain
    })
  }

  return { pad, bass, pluck, kick, hat, clap, riser, impact, bell, sparkle, zap, dissonance }
}

// Stereo ping-pong delay with a darker feedback path.
const pingPong = (input: Bus, seconds: number, feedback: number) => {
  const out = new Bus(input.length)
  const size = Math.round(seconds * rate)
  const bufL = new Float32Array(size)
  const bufR = new Float32Array(size)
  let toneL = 0
  let toneR = 0
  for (let i = 0; i < input.length; i++) {
    const j = i % size
    const dl = bufL[j]!
    const dr = bufR[j]!
    out.l[i] = dl
    out.r[i] = dr
    toneL += 0.35 * (dr - toneL)
    toneR += 0.35 * (dl - toneR)
    bufL[j] = (input.l[i]! + input.r[i]!) * 0.5 + toneL * feedback
    bufR[j] = toneR * feedback
  }
  return out
}

// Freeverb: eight damped combs and four allpasses per channel.
const freeverb = (input: Bus, room = 0.86, damp = 0.3) => {
  const out = new Bus(input.length)
  const scale = rate / 44_100
  const channel = (spread: number, target: Float32Array) => {
    const combs = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617].map(n => ({
      buf: new Float32Array(Math.round((n + spread) * scale)),
      i: 0,
      store: 0
    }))
    const allpasses = [556, 441, 341, 225].map(n => ({ buf: new Float32Array(Math.round((n + spread) * scale)), i: 0 }))
    for (let k = 0; k < input.length; k++) {
      const x = (input.l[k]! + input.r[k]!) * 0.015
      let y = 0
      for (const comb of combs) {
        const v = comb.buf[comb.i]!
        comb.store = v * (1 - damp) + comb.store * damp
        comb.buf[comb.i] = x + comb.store * room
        comb.i = (comb.i + 1) % comb.buf.length
        y += v
      }
      for (const allpass of allpasses) {
        const v = allpass.buf[allpass.i]!
        allpass.buf[allpass.i] = y + v * 0.5
        allpass.i = (allpass.i + 1) % allpass.buf.length
        y = v - y
      }
      target[k] = y
    }
  }
  channel(0, out.l)
  channel(23, out.r)
  return out
}

// ---------------------------------------------------------------------------
// The score

type Style = {
  readonly name: string
  readonly chords: readonly string[]
  readonly cutoff: number
  readonly arp: 0 | 2 | 4 // notes per beat
  readonly kick: 0 | 2 | 4 // per bar
  readonly hat: boolean
  readonly clap: boolean
}

const intro: Style = { name: "intro", chords: ["Am"], cutoff: 700, arp: 0, kick: 0, hat: false, clap: false }
const outro: Style = { name: "outro", chords: ["Am"], cutoff: 1400, arp: 2, kick: 0, hat: false, clap: false }
// One style per middle scene, in order; a longer demo starts again from the first.
const middle: readonly Style[] = [
  { name: "arp", chords: ["Am", "F", "C", "G"], cutoff: 1200, arp: 2, kick: 0, hat: false, clap: false },
  { name: "pulse", chords: ["F", "G", "Em", "Am"], cutoff: 1600, arp: 4, kick: 2, hat: false, clap: false },
  { name: "drive", chords: ["Dm", "Am", "F", "G"], cutoff: 2000, arp: 4, kick: 2, hat: true, clap: false },
  { name: "peak", chords: ["Am", "F", "C", "G"], cutoff: 2800, arp: 4, kick: 4, hat: true, clap: true },
  { name: "breathe", chords: ["F", "C", "G", "Am"], cutoff: 1800, arp: 2, kick: 2, hat: true, clap: false },
  { name: "lift", chords: ["Dm", "F", "G", "Am"], cutoff: 2400, arp: 4, kick: 4, hat: true, clap: true }
]

const chordTones: Record<string, readonly number[]> = {
  Am: [9, 0, 4], C: [0, 4, 7], Dm: [2, 5, 9], Em: [4, 7, 11], F: [5, 9, 0], G: [7, 11, 2]
}
// The pitch class of each tone in the octave that starts at `low`.
const voiceIn = (tones: readonly number[], low: number) => tones.map(pc => low + ((pc - low + 120) % 12))
const pentatonic = Array.from({ length: 48 }, (_, i) => 48 + i).filter(midi => [9, 0, 2, 4, 7].includes(midi % 12))

const tempo = 100

const compose = async () => {
  const idleLimit = Number(options["idle-limit"])
  const recording = await readRecording(options.cast!, idleLimit)
  const duration = Number((await Bun.$`ffprobe -v error -show_entries format=duration -of csv=p=0 ${options.video!}`.text()).trim())
  const length = Math.ceil(duration * rate)
  const random = mulberry32(Number(options.seed))
  const mixer = createMixer(length)
  const play = instruments(mixer, random)

  // Sections start at the scene captions. Each one gets the tempo closest to
  // `tempo` that fits a whole number of half bars, so every scene starts on a
  // downbeat.
  const starts = recording.scenes.map(scene => scene.time)
  if (starts.length === 0 || starts[0]! > 2) starts.unshift(0)
  else starts[0] = 0
  const sections = starts.map((start, index) => {
    const end = starts[index + 1] ?? duration
    const halfBars = Math.max(1, Math.round(((end - start) * tempo) / 60 / 2))
    const style = index === 0 ? intro : index === starts.length - 1 && recording.poweroff ? outro : middle[(index - 1) % middle.length]!
    return { start, end, beat: (end - start) / (halfBars * 2), beats: halfBars * 2, style }
  })
  const sectionAt = (time: number) => sections.findLast(section => section.start <= time + 1e-6) ?? sections[0]!
  const quantize = (time: number, division = 4) => {
    const section = sectionAt(time)
    const step = section.beat / division
    return section.start + Math.round((time - section.start) / step) * step
  }
  const chordAt = (time: number) => {
    const section = sectionAt(time)
    const bar = Math.floor((time - section.start + 1e-6) / (section.beat * 4))
    return chordTones[section.style.chords[bar % section.style.chords.length]!]!
  }

  // Ctrl+C cuts the music until the next beat that is at least half a beat away.
  const ducks = recording.interrupts.map(time => {
    const section = sectionAt(time)
    const beat = Math.ceil((time - section.start) / section.beat + 0.5)
    return { from: time, to: section.start + beat * section.beat }
  })
  const ducked = (time: number) => ducks.some(duck => time >= duck.from - 0.01 && time < duck.to)
  const poweroffAt = recording.poweroff ? quantize(recording.poweroff.time) : Infinity

  const pump = new Float32Array(length).fill(1)
  const kickAt = (time: number, gain: number) => {
    play.kick(time, gain)
    const first = Math.round(time * rate)
    for (let k = 0; k < 0.4 * rate; k++) {
      const t = k / rate
      const depth = 0.55 * Math.min(1, t / 0.005) * Math.exp(-t * 9)
      if (first + k < length) pump[first + k] = Math.min(pump[first + k]!, 1 - depth)
    }
  }

  for (const [index, section] of sections.entries()) {
    const { style, beat, start } = section
    const isOutro = style === outro
    if (isOutro) {
      // One long chord whose filter closes after poweroff.
      const tones = voiceIn(chordTones.Am!, 57)
      for (const midi of [...tones, 45]) play.pad(start, section.end - start - 1.6, midi, 0.05, style.cutoff, 260, 0.6)
      play.bass(start, Math.min(section.end, poweroffAt + beat) - start, 33, 0.22)
    }
    for (let b = 0; b < section.beats; b++) {
      const time = start + b * beat
      const tones = chordAt(time)
      if (!isOutro && b % 4 === 0) {
        const barLength = Math.min(4, section.beats - b) * beat
        const attack = index === 0 ? 1.8 : 0.35
        for (const midi of [...voiceIn(tones, 55), voiceIn(tones, 43)[0]!]) play.pad(time, barLength, midi, 0.05, style.cutoff, style.cutoff * 1.15, attack)
        if (index === 0) play.bass(time, barLength, voiceIn(tones, 33)[0]!, 0.2)
      }
      if (time >= poweroffAt || ducked(time)) continue
      if (index > 0 && !isOutro) play.bass(time, beat * 0.85, voiceIn(tones, 33)[0]!, 0.22)
      const inBar = b % 4
      if (style.kick === 4 || (style.kick === 2 && inBar % 2 === 0)) kickAt(time, 0.55)
      if (style.clap && inBar % 2 === 1) play.clap(time, 0.35)
      if (style.hat && !ducked(time + beat / 2)) play.hat(time + beat / 2, 0.12)
      for (let n = 0; n < style.arp; n++) {
        const at = time + (n * beat) / style.arp
        if (at >= poweroffAt || ducked(at)) continue
        const notes = voiceIn(tones, 64)
        const step = b * style.arp + n
        const pattern = [0, 1, 2, 1, 2, 0, 2, 1]
        play.pluck(at, notes[pattern[step % pattern.length]!]! + (step % 8 >= 4 ? 12 : 0), 0.09, step % 2 ? 0.35 : -0.35)
      }
    }
  }

  // Scene captions: a riser into each one, an impact on it.
  for (const [index, section] of sections.entries()) {
    if (index === 0) {
      if (recording.scenes[0]) play.impact(recording.scenes[0].time, 0.25)
      continue
    }
    const previous = sections[index - 1]!
    play.riser(section.start, Math.min(previous.beat * 4, (section.start - previous.start) * 0.6), 0.22)
    play.impact(section.start, 0.6)
  }

  // Commands: a bell on the beat grid, a sparkle as long as the output.
  let previousNote = 76
  for (const command of recording.commands) {
    const time = quantize(command.time)
    const pan = (random() - 0.5) * 0.8
    if (command === recording.poweroff) {
      // The services stop in reverse order: one falling note each.
      const count = Math.max(1, recording.stops)
      const spacing = Math.min(sectionAt(time).beat / 2, (duration - 2 - time) / count)
      const top = pentatonic.indexOf(81)
      for (let n = 0; n < count; n++) play.bell(time + n * spacing, pentatonic[top - n]!, 0.14, n % 2 ? 0.4 : -0.4, 3.5)
      play.impact(time + count * spacing, 0.35)
      continue
    }
    const candidates = voiceIn(chordAt(time), 69).flatMap(midi => [midi, midi + 12]).filter(midi => midi !== previousNote && midi <= 88)
    candidates.sort((a, b) => Math.abs(a - previousNote) - Math.abs(b - previousNote))
    const note = candidates[Math.floor(random() * Math.min(3, candidates.length))]!
    previousNote = note
    play.bell(time, note, 0.13, pan)
    const sparkles = Math.min(7, Math.ceil(Math.log2(command.lines + 1)))
    const step = sectionAt(time).beat / 8
    const first = pentatonic.findIndex(midi => midi > note)
    for (let n = 0; n < sparkles; n++) play.sparkle(time + (n + 1) * step, pentatonic[Math.min(pentatonic.length - 1, first + n)]!, 0.05 * (1 - n / 9), -pan + (n % 2 ? 0.3 : -0.3))
    if (command.failed) play.dissonance(time, 0.16)
  }
  for (const duck of ducks) play.zap(duck.from, 0.13)

  // Mix down.
  const { buses } = mixer
  const delay = pingPong(buses.delay, (60 / tempo) * 0.75, 0.38)
  for (let i = 0; i < length; i++) {
    buses.reverb.l[i]! += delay.l[i]! * 0.3
    buses.reverb.r[i]! += delay.r[i]! * 0.3
  }
  const reverb = freeverb(buses.reverb)
  const duckGain = new Float32Array(length).fill(1)
  for (const duck of ducks) {
    const from = Math.round(duck.from * rate)
    const to = Math.round(duck.to * rate)
    for (let i = from; i < Math.min(length, to + 0.05 * rate); i++) {
      const fadeIn = Math.min(1, (i - from) / (0.01 * rate))
      const fadeOut = i < to ? 1 : 1 - (i - to) / (0.05 * rate)
      duckGain[i] = 1 - 0.85 * fadeIn * fadeOut
    }
  }
  const left = new Float32Array(length)
  const right = new Float32Array(length)
  let peak = 0
  for (let i = 0; i < length; i++) {
    const t = i / rate
    const fade = Math.min(1, (duration - t) / 1.2)
    const tonal = pump[i]! * duckGain[i]!
    const l = buses.tonal.l[i]! * tonal + buses.drums.l[i]! * duckGain[i]! + buses.events.l[i]! + reverb.l[i]! * 0.9 + delay.l[i]! * 0.5
    const r = buses.tonal.r[i]! * tonal + buses.drums.r[i]! * duckGain[i]! + buses.events.r[i]! + reverb.r[i]! * 0.9 + delay.r[i]! * 0.5
    left[i] = Math.tanh(l * fade)
    right[i] = Math.tanh(r * fade)
    peak = Math.max(peak, Math.abs(left[i]!), Math.abs(right[i]!))
  }
  for (let i = 0; i < length; i++) {
    left[i]! *= 0.9 / peak
    right[i]! *= 0.9 / peak
  }

  console.table(sections.map((section, index) => ({
    start: section.start.toFixed(2),
    bpm: (60 / section.beat).toFixed(1),
    beats: section.beats,
    style: section.style.name,
    scene: recording.scenes[index]?.title ?? ""
  })))
  const failed = recording.commands.filter(command => command.failed).map(command => command.text)
  console.log(`${recording.commands.length} commands, ${recording.interrupts.length} Ctrl+C, ${recording.stops} services stopped, failed: ${failed.join(" · ") || "none"}`)
  return { left, right }
}

const writeWav = async (path: string, left: Float32Array, right: Float32Array) => {
  const view = new DataView(new ArrayBuffer(44 + left.length * 4))
  const text = (offset: number, value: string) => [...value].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)))
  text(0, "RIFF")
  view.setUint32(4, 36 + left.length * 4, true)
  text(8, "WAVEfmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 2, true)
  view.setUint32(24, rate, true)
  view.setUint32(28, rate * 4, true)
  view.setUint16(32, 4, true)
  view.setUint16(34, 16, true)
  text(36, "data")
  view.setUint32(40, left.length * 4, true)
  for (let i = 0; i < left.length; i++) {
    view.setInt16(44 + i * 4, Math.round(Math.max(-1, Math.min(1, left[i]!)) * 32767), true)
    view.setInt16(46 + i * 4, Math.round(Math.max(-1, Math.min(1, right[i]!)) * 32767), true)
  }
  await Bun.write(path, view.buffer)
}

const { left, right } = await compose()
const wav = options.out!.replace(/\.[^.]+$/, ".wav")
await writeWav(wav, left, right)

// Two-pass loudness normalization to -16 LUFS, then the audio joins the
// untouched video stream.
const target = "I=-16:TP=-1.5:LRA=11"
const measured = await Bun.$`ffmpeg -hide_banner -nostats -i ${wav} -af loudnorm=${target}:print_format=json -f null -`.quiet()
const json = measured.stderr.toString().match(/\{[^{}]*\}/)?.[0]
if (!json) throw new Error("ffmpeg did not print the loudness measurements")
const m = JSON.parse(json) as Record<string, string>
const loudnorm = `loudnorm=${target}:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true`
await Bun.$`ffmpeg -y -hide_banner -loglevel error -i ${options.video!} -i ${wav} -map 0:v -map 1:a -c:v copy -af ${loudnorm} -ar 48000 -c:a aac -b:a 192k -shortest -movflags +faststart ${options.out!}`
console.log(`${wav}\n${options.out}`)
