import os from 'node:os';

try {
  os.userInfo();
} catch {
  // Some restricted Windows process tokens cannot satisfy uv_os_get_passwd.
  // tsx needs only a stable, non-sensitive name for its temporary directory.
  os.userInfo = () => ({
    username: process.env.USERNAME ?? 'codex',
    uid: -1,
    gid: -1,
    shell: null,
    homedir: process.env.USERPROFILE ?? os.tmpdir()
  });
}
