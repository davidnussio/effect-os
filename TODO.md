# v0.6.1 — Interactive Playground

Obiettivo: aprire EffectOS, esplorare una home reale, manipolare file e dati,
servire una pagina locale e sperimentare con processi, servizi e fiber.
La console rimane quella di PID 1. La home è volatile e il guest gira come root.

## Piano

- [x] **Shell e filesystem** — home deterministica in `/home/user`, `~`, `cd`,
  prompt con stato, Tab per nomi, percorsi e campi, `history`, `clear`,
  `help <comando>`, `man`, `which`, `echo`, `>`, `>>`, `touch`, `mkdir`,
  `rm`, `cp`, `mv`, `ln`, `reset-demo`.
- [x] **Esplorazione** — `find`, `tree`, `du`, `df`, `stat`, `grep`, `head`,
  `tail -f`, `wc`, `less`, `diff`, `base64`, `sha256sum`.
- [x] **Dati** — `open` JSON/CSV e `from-json`, inferenza dei campi,
  `count`, `sum`, `avg`, `group-by`, `unique`, `reverse`, `skip`,
  `describe`, `save`. Conservare la convalida statica delle pipeline esistenti.
- [x] **Sistema e applicazioni** — `date`, `whoami`, `id`, `env`, `sleep`,
  `reboot`, `edit` con ricerca, salvataggio e colori, `top`, `watch`.
- [x] **Rete** — `hostname`, `ss`, `ping`, `nslookup`, `curl`, server HTTP
  `serve` interrompibile. Loopback nella VM web, rete esterna in QEMU nativo.
- [x] **Giochi e guida** — `fastfetch` al boot, `matrix`, `snake`, `fortune`,
  `cowsay`, `cal`, `colors`, `benchmark`, `tour` con otto missioni verificabili.
- [x] **Verifica** — test host, typecheck, immagini riproducibili, controlli
  seriali QEMU, prova del percorso web e documentazione delle limitazioni.

Verificato il 12 dicembre 2026: `bun check`, `bun test` (131 test),
`./scripts/verify-build.sh` (due build identiche, poi i guest release,
playground, supervision e failed-mount) e la pagina web in Chrome headless
con `scripts/web-test/webtest.ts` (ping su loopback, `serve` e `curl`,
`open | group-by`, `edit` con salvataggio, una missione di `tour`).
I limiti sono descritti nel README e in fondo a `docs/TOUR.md`.

## Prova guidata

1. Avviare `tour` e provare una missione. Usare Tab, la cronologia e `help find`.
2. Creare un file con `echo ciao > playground/hello.txt`, modificarlo con
   `edit playground/hello.txt` e rileggerlo con `cat`.
3. Provare `find . | filter type = file | sort size desc | take 3` e
   `open data/users.json | filter age > 30 | save playground/adults.csv`.
4. Eseguire `cd website`, `serve 8080 &`, `curl http://localhost:8080`,
   poi `jobs` e `kill %1` se è il primo job.
5. Provare `top`, `watch uptime`, `snake`, tornare al prompt e spegnere.
