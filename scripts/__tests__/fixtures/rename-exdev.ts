import { join } from "node:path";
import { writeFileSync } from "node:fs";

// Synthetic syscall failure, not a simulated mv: GNU mv itself decides whether
// to copy after EXDEV. Match one source so result-file writes and rollback of
// unrelated paths still use the real filesystem.
export function renameExdev(root: string, source: string): Record<string, string> {
	const code = join(root, "rename-exdev.c");
	const library = join(root, "rename-exdev.so");
	writeFileSync(code, String.raw`
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int inject(const char *source) {
  const char *target = getenv("TEST_RENAME_EXDEV_SOURCE");
  if (!target || strcmp(source, target)) return 0;
  const char *log = getenv("TEST_RENAME_EXDEV_LOG");
  if (log) {
    int fd = open(log, O_WRONLY | O_CREAT | O_APPEND, 0600);
    if (fd >= 0) { write(fd, "EXDEV\n", 6); close(fd); }
  }
  errno = EXDEV;
  return 1;
}
int rename(const char *from, const char *to) {
  if (inject(from)) return -1;
  int (*next)(const char *, const char *) = dlsym(RTLD_NEXT, "rename");
  return next(from, to);
}
int renameat(int fromfd, const char *from, int tofd, const char *to) {
  if (inject(from)) return -1;
  int (*next)(int, const char *, int, const char *) = dlsym(RTLD_NEXT, "renameat");
  return next(fromfd, from, tofd, to);
}
int renameat2(int fromfd, const char *from, int tofd, const char *to, unsigned flags) {
  if (inject(from)) return -1;
  int (*next)(int, const char *, int, const char *, unsigned) = dlsym(RTLD_NEXT, "renameat2");
  return next(fromfd, from, tofd, to, flags);
}
`);
	const built = Bun.spawnSync(["cc", "-shared", "-fPIC", "-Wall", "-Wextra", "-Werror", "-o", library, code, "-ldl"], {
		stdout: "pipe", stderr: "pipe",
	});
	if (built.exitCode !== 0) throw new Error(`cannot compile EXDEV fault fixture: ${built.stderr.toString()}`);
	return {
		LD_PRELOAD: library,
		TEST_RENAME_EXDEV_SOURCE: source,
		TEST_RENAME_EXDEV_LOG: join(root, "rename-exdev.log"),
	};
}
