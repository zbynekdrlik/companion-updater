## SSH Simple

Runs a command on a remote machine over SSH with key authentication.

- **Host**: DNS name of the machine.
- **User**: SSH user.
- **Private key file**: full path of the key on the Companion machine. The key is read from the file; it is never stored in the connection or written to the log.
- Action **Run a command**: runs one command. Exit code 0 is logged as done; any other code is logged as an error with the first part of stderr.
- The status is green while the SSH connection is open. When the machine is off, the module retries (1 s, doubling up to 30 s) and logs the reason once.

Pin the key on the remote side with a forced command (`command="…"` in `authorized_keys`) so the key can do only that one thing.
