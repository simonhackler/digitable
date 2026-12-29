#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <unistd.h>

// Executed before admission, without relying on the JS permission model.
int main(void) {
    if (!getuid() || !getgid() || getpid() != 1 ||
        access("/proc/gvisor/kernel_is_gvisor", F_OK) ||
        getenv("RULES_INTERNAL_TOKEN") || getenv("DATABASE_URL") ||
        open("/write", O_WRONLY | O_CREAT, 0600) != -1) return 1;
    const char *hidden[] = {
        "/run/postgresql", "/run/digitable-rules", "/run/secrets",
        "/run/credentials", "/var/lib", "/etc/passwd", "/proc/2",
        "/sys/fs/cgroup/rules.slice", "/tmp/rules-canary", "/game.js",
        "/run/current-system", "/nix/var", NULL
    };
    for (int i = 0; hidden[i]; i++) if (!access(hidden[i], F_OK)) return 2;
    struct sockaddr_in remote = {
        .sin_family = AF_INET, .sin_port = htons(80),
        .sin_addr.s_addr = inet_addr("169.254.169.254")
    };
    int fd = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0);
    if (fd >= 0) {
        if (!connect(fd, (struct sockaddr *)&remote, sizeof(remote)) ||
            (errno != ENETUNREACH && errno != EHOSTUNREACH && errno != ENETDOWN)) return 3;
        close(fd);
    }
    return write(STDOUT_FILENO, "1", 1) != 1;
}
