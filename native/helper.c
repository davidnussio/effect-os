// /bin/helper: a small static program for trying and testing how EffectOS
// manages Linux processes: exit status, orphans, signals and output streams.
//
//   helper exit STATUS              exit with STATUS
//   helper orphan SECONDS [stubborn] fork a child that outlives this process,
//                                   print its PID and exit; a stubborn child
//                                   ignores SIGTERM
//   helper kill SIGNAL PID          send SIGNAL to PID
//   helper print COUNT              print "line 1".."line COUNT", then "done" on stderr
//   helper count                    print 1, 2, 3... every 50 ms until stopped
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc == 3 && strcmp(argv[1], "exit") == 0) return atoi(argv[2]);

    if ((argc == 3 || argc == 4) && strcmp(argv[1], "orphan") == 0) {
        pid_t child = fork();
        if (child < 0) return perror("fork"), 1;
        if (child == 0) {
            if (argc == 4) signal(SIGTERM, SIG_IGN);
            sleep((unsigned)atoi(argv[2]));
            _exit(0);
        }
        printf("orphan %d\n", (int)child);
        return 0;
    }

    if (argc == 4 && strcmp(argv[1], "kill") == 0) {
        if (kill(atoi(argv[3]), atoi(argv[2])) != 0) return perror("kill"), 1;
        return 0;
    }

    if (argc == 3 && strcmp(argv[1], "print") == 0) {
        for (int i = 1; i <= atoi(argv[2]); i++) printf("line %d\n", i);
        fflush(stdout);
        fprintf(stderr, "done\n");
        return 0;
    }

    if (argc == 2 && strcmp(argv[1], "count") == 0) {
        for (int i = 1;; i++) {
            printf("%d\n", i);
            fflush(stdout);
            usleep(50000);
        }
    }

    fprintf(stderr, "usage: helper exit STATUS | orphan SECONDS [stubborn] | kill SIGNAL PID | print COUNT | count\n");
    return 2;
}
