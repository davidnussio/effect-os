# Giro di prova in EffectOS

Una sequenza di comandi da provare al prompt `effect:~ #` per capire come funziona EffectOS: comandi che restituiscono dati, pipe tipizzate, servizi, fiber, schedule e tracce. I comandi sono stati provati sul guest ARM64 in QEMU con l'immagine v0.6.1.

La shell parte in `/home/user`. Se preferisci farti guidare, scrivi `tour`: propone otto missioni e controlla il risultato dei comandi che esegui. Il Tab completa comandi, percorsi e campi. La sezione 11 raccoglie i comandi del playground.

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

- Gli stadi sono `filter`, `sort`, `select`, `take`, `skip`, `reverse`, `unique`, `count`, `sum`, `avg`, `group-by` e `describe`.
- `ps | describe` elenca i campi di un comando con il loro tipo.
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

## 11. Il playground

La home contiene documenti, due piccoli progetti, dati JSON e CSV, log e un sito. Tutto sta in RAM.

```text
fastfetch
tree ~
cat README.md
echo "Ciao EffectOS!" > playground/ciao.txt
echo "Seconda riga" >> playground/ciao.txt
cat playground/ciao.txt
mkdir -p playground/a/b
cp welcome.txt playground/a/b
mv playground/a/b/welcome.txt playground/benvenuto.txt
rm -r playground/a
```

- `~` è la home e `cd` senza argomenti ci torna. Il prompt mostra la cartella e diventa rosso con un `!` dopo un comando fallito.
- `>` scrive l'output in un file e `>>` lo aggiunge in fondo. Dentro `filter`, `>` resta un confronto.

Cercare nei file:

```text
find . | filter type = file | sort size desc | take 3
find . | filter name ~ .ts | select path size
find ~ -name "*.md"
grep ERROR logs/application.log | take 5
grep -i error logs/application.log | count
head -n 3 logs/access.log
tail -f logs/access.log
wc README.md
diff downloads/example.txt downloads/archive.txt
sha256sum welcome.txt
```

- Anche `find` e `grep` restituiscono record, quindi si filtrano e si ordinano come gli altri.
- `tail -f` aspetta nuove righe: fermalo con **Ctrl+C**.

Dati con i campi presi dal file:

```text
open data/users.json | describe
open data/users.json | filter age > 30 | select name email | take 5
open data/users.json | group-by city
open data/products.json | sort price desc | take 5
open data/products.json | avg price
open data/countries.csv | filter continent = Europe | count
open data/products.json | filter price > 100 | save playground/cari.csv
ps | json > playground/processi.json
```

- `open` legge JSON e CSV. I campi vengono dai dati, ma la pipe viene controllata lo stesso prima di essere eseguita: `open data/users.json | filter eta > 30` risponde che il campo non esiste.
- `save` sceglie JSON o CSV dall'estensione del file.

Un editor e le altre applicazioni a tutto schermo:

```text
edit documents/todo.txt
less README.md
top
watch "ps | sort residentBytes desc | take 5"
fiber-tree
snake
matrix
```

- In `edit`: frecce per muoversi, **Ctrl+S** salva, **Ctrl+F** cerca, **Ctrl+X** esce e chiede conferma se ci sono modifiche. I file `.ts`, `.js` e `.json` sono colorati.
- `edit` scrive le modifiche in un file temporaneo accanto all'originale e lo rinomina al suo posto. `Effect.acquireRelease` lo cancella se il salvataggio fallisce o viene interrotto.
- `fiber-tree` avvia un albero di fiber veri: ognuno forka i figli nel proprio scope. Con le frecce si sceglie un fiber, **k** lo interrompe, **f** lo fa fallire, **n** gli aggiunge un figlio, **r** riparte. Quando un fiber finisce, lo scope interrompe i figli e il fiber si chiude solo dopo di loro; i fratelli continuano.
- `top`, `watch`, `less`, `fiber-tree`, `snake` e `matrix` si chiudono con `q`.

Un server web dentro il guest:

```text
cd ~/website
serve 8080 &
jobs
curl http://localhost:8080
curl http://localhost:8080/users.json | from-json | filter active = true
ss | filter state = LISTEN
edit index.html
curl http://localhost:8080
kill %1
cd
```

- `serve` è un job: `kill %1` lo ferma e libera la porta. Usa il numero che mostra `jobs`.
- Per aprire il sito dal Mac: `serve 8080 0.0.0.0 &` nel guest, poi `http://localhost:8080` nel browser del Mac. Senza `0.0.0.0` il server ascolta solo dentro il guest. `boot.sh` inoltra la porta 8080; l'indirizzo del guest, `10.0.2.15`, dal Mac non risponde.
- `from-json` trasforma il testo di `curl` in record.
- `ping -c 2 127.0.0.1` e `nslookup localhost` funzionano anche nel browser.

Per finire: `help find` mostra un esempio per ogni comando, `history` elenca i comandi della sessione, `reset-demo` ripristina i file di esempio senza toccare i tuoi e `reboot` riavvia la macchina.

## Limiti di questa immagine

- **La home è in RAM.** Un riavvio cancella ogni modifica. Il guest ha un solo utente, root.
- **Nel browser c'è solo loopback.** `serve`, `curl` e `ping` funzionano su `localhost` e niente raggiunge Internet. In QEMU sul Mac il guest raggiunge Internet dalla rete utente di QEMU: funzionano anche `nslookup example.com`, `curl https://example.com` e `ping 1.1.1.1`.
- **Comandi essenziali.** `curl` fa solo richieste GET e restituisce al massimo 4 MiB di testo. `grep` cerca un testo fisso, `find` accetta `-name` con un glob oppure `-type`. `edit` e `less` aprono file di testo fino a 1 MiB.
- **Una sola redirezione.** Una riga ha un solo `>` o `>>` in fondo. Non ci sono redirezione dell'input, `;` e variabili.

- **Due programmi esterni.** Oltre a `/init` ci sono solo `/bin/helper` e `/bin/ping4`, che `ping` usa per ogni richiesta: non ci sono altri comandi Unix da lanciare con `run` o `exec`.
- **Durate in secondi decimali.** `duration`, `total` e `max` sono secondi con decimali (per esempio `0.015` vuol dire 15 ms): per ora la tabella non li formatta.
