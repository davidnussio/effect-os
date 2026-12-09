# Giro di prova in EffectOS

Una sequenza di comandi da provare al prompt `effect:/ #` per capire come funziona EffectOS: comandi che restituiscono dati, pipe tipizzate, servizi, fiber, schedule e tracce. I comandi sono stati provati sul guest ARM64 in QEMU con l'immagine v0.6.

## Avvio

```sh
./build.sh
./boot.sh
```

Il guest parte in meno di un secondo. Per uscire scrivi `poweroff`, oppure premi **Ctrl+A** e poi **X** per chiudere QEMU.

Per una versione automatica da filmare c'è `./scripts/demo.exp`: avvia il guest, scrive i comandi a velocità umana con una didascalia per scena e alla fine spegne. Con `DEMO_STEP=1` aspetta Invio prima di ogni scena, con `DEMO_END=shell` ti lascia il prompt.

## 1. Orientarsi

```text
help
help | filter name ~ sched | select usage description
pid
uname
ls /
cd /proc
pwd
cd /
cat /etc/os-release
```

- `pid` risponde `1`: la shell gira dentro init, non c'è un processo shell separato.
- Ogni comando restituisce dati con uno schema; è la shell che li stampa come tabella o come elenco di campi.

## 2. Le pipe sono dati, non testo

```text
ls /lib | json
ls /lib | filter type = file | sort size desc | select name size
ls / | select name type | csv
ls / | select name | take 3 | text
ps | sort residentBytes desc | take 3 | select pid name residentBytes
ps | filter pid < 3
mount | select source target type
```

- Gli stadi sono `filter`, `sort`, `select` e `take`.
- L'output si sceglie con `table` (quello predefinito), `json`, `csv` o `text`.
- `filter` accetta `=`, `!=`, `<`, `<=`, `>`, `>=` e `~` (contiene).
- I campi in byte accettano unità, per esempio `ls /lib | filter size > 100kB`.

## 3. La pipe viene controllata prima di eseguire il comando

```text
ps | filter rss > 1MB
ls / | filter size > tanto
free | take 1
```

- `ps | filter rss > 1MB` risponde che il campo non esiste ed elenca quelli disponibili.
- `ls / | filter size > tanto` spiega che vuole una dimensione come `100MB`.
- `free | take 1` risponde che `free` non restituisce un elenco di record, quindi accetta solo `json`. Infatti `free | json` e `uptime | json` funzionano.

## 4. Errori tipizzati

```text
cat
cat /nope
cd /init
kill 1
kill %3
```

- Ogni errore ha un tipo e un messaggio, non un codice di uscita.
- `kill 1` viene rifiutato: EffectOS si spegne con `poweroff`, non con un segnale.

## 5. Il sistema: servizi, rete, log, configurazione

```text
services | select name status | text
services | filter status != running
ip | select name up ipv4
logs
logs | filter service = network | select message | text
config
config | filter source != default
```

- I servizi formano un grafo che parte in ordine: kernel, mount, config, network, … fino a shell.
- La configurazione arriva da `/etc/effectos.conf` e dalla riga di comando del kernel; la colonna `source` dice da dove viene ogni valore.

## 6. Fiber, job e processi

```text
fibers
ls / | select name | take 2 | text &
jobs
fg
exec /init | filter line ~ Welcome | select line | text
kill #4
```

- Con `&` il comando gira in un fiber in background: compare `[1] #n` e il prompt torna subito.
- `fg` aspetta il job e ne mostra l'output.
- `exec /init` lancia un secondo Bun come processo Linux vero e ne trasmette le righe come dati. Per altri esperimenti con i processi c'è `/bin/helper` (sezione 7).
- `kill #4` viene rifiutato perché quel fiber appartiene a un servizio. Il numero del fiber `shell` può cambiare: controllalo con `fibers`.

## 7. Un programma Linux vero: /bin/helper

L'immagine contiene `/bin/helper` ([native/helper.c](../native/helper.c)), un piccolo programma statico che serve a vedere come EffectOS gestisce i processi Linux. Il percorso `/bin` è nel `PATH`, quindi basta scrivere `helper`.

```text
ls /bin
exec helper print 3 | select source line
exec helper exit 3
run helper exit 7
exec helper count | take 5 | select line | text
exec helper count
```

- `exec` trasforma stdout e stderr del programma in righe `{ source, line }`, che puoi filtrare come gli altri dati.
- `exec helper exit 3` fallisce con un errore tipizzato; `run helper exit 7` invece restituisce lo stato di uscita.
- `take 5` chiude il flusso e ferma il programma.
- `exec helper count` non finisce da solo: le righe compaiono mentre conta, premi **Ctrl+C** per interromperlo. Poi `ps | filter name = helper` deve essere vuoto.

Processi in background e processi orfani:

```text
exec helper count | take 1000000 &
ps | filter name = helper | select pid name ppid
fibers | filter owner = job
kill %1
ps | filter name = helper
run helper orphan 3
```

- Il job in background tiene vivo un processo `helper`; `kill %1` interrompe il fiber e il programma si ferma.
- `helper orphan 3` crea un figlio, ne stampa il PID ed esce subito. Il figlio resta orfano e passa a PID 1: guarda `cat /proc/<pid>/stat` (il quarto campo, il genitore, è `1`), aspetta 3 secondi e riprova. Risponde `ENOENT` perché init l'ha raccolto.
- Attenzione: `run helper kill 15 1` manda SIGTERM a init e spegne la macchina, come `poweroff`.

## 8. Schedule al posto di cron

```text
schedule tick 2s "uptime | text"
```

Aspetta qualche secondo, poi:

```text
schedules | select name runs lastStatus nextRun
schedules | select output | text
fibers
unschedule tick
schedule nightly "0 3 * * *" "logs | take 1"
schedules | select name when nextRun
unschedule nightly
```

- Una pipeline dentro `schedule` va tra virgolette.
- Lo schedule compare in `fibers` con owner `schedule`.
- Con l'espressione cron, `nextRun` mostra la prossima esecuzione alle 03:00 UTC.
- Uno schedule si può anche dichiarare in `/etc/effectos.conf`, per esempio `schedule.heartbeat = 1m uptime | text`.

## 9. Tracce e metriche

```text
traces | take 10
traces | filter status = failed | select name error
traces | sort duration desc | take 3 | select name duration
metrics
```

- Ogni riga che scrivi è una traccia: il comando, ogni stadio della pipe e il formato di output sono span sotto la riga.
- Il `cat /nope` della sezione 4 e `exec helper exit 3` compaiono tra gli span falliti.
- `metrics` conta, per ogni comando, esecuzioni, fallimenti, tempo totale e tempo massimo.
- Anche `traces` è un comando che restituisce dati, quindi si può filtrare come tutti gli altri.

## 10. Ciclo di vita

```text
mount tmpfs /root
mount | filter type = tmpfs
exit
```

- `exit` viene rifiutato: init non può terminare.
- **Ctrl+D** chiude la sessione; init ne apre una nuova e lo scrive nei log. Poi prova `logs | filter service = shell`.
- `poweroff` mostra i servizi che si fermano in ordine inverso (shell, scheduler, processi, rete, …) e alla fine la macchina si spegne.

## Limiti di questa immagine

- **Un solo programma esterno.** Oltre a `/init` c'è solo `/bin/helper`: non ci sono altri comandi Unix da lanciare con `run` o `exec`.
- **Durate in secondi decimali.** `duration`, `total` e `max` sono secondi con decimali (per esempio `0.015` vuol dire 15 ms): per ora la tabella non li formatta.
