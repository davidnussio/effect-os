// Guest test helper. verify-build.sh appends it to a copy of the initramfs as
// /test/helper; the release image does not contain it.
//
//   helper exit STATUS              exit with STATUS
//   helper orphan SECONDS [stubborn] fork a child that outlives this process,
//                                   print its PID and exit; a stubborn child
//                                   ignores SIGTERM
//   helper kill SIGNAL PID          send SIGNAL to PID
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

    fprintf(stderr, "usage: helper exit STATUS | orphan SECONDS [stubborn] | kill SIGNAL PID\n");
    return 2;
}
