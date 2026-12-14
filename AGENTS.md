# AGENTS.md

README.md has the quickstart. docs/setup.md and docs/configuration.md have the setup, the commands and the contract of the environment. These notes are for the agents that work in this repository.

## Varlock and the keys of the providers

- [Varlock](https://varlock.dev) reads `.env.schema` and gets each key of a provider from the password store of the machine. GNU Pass holds the keys in `dotfiles/api-keys/<provider>`.
- `.env` holds no key of a provider. Do not put a key in `.env`, in another file of the tree, in a command line, in a log or in the environment of the shell.
- Start the live worker with `bun run dev:worker:live`. The worker then holds a placeholder in the place of each key, and the proxy of Varlock puts the true key on the wire to the host of the provider.
- Start another command that needs a key in the same way: `bash scripts/proxy.sh <command>`.
- `bun run dev:worker` starts the worker with no proxy, so it needs the three keys in `.env`. Without a key, it stops with a message that names the variable. Do not add a key to make the command start. Use `bun run dev:worker:live`.
- When a change adds a variable to `.env.example`, add it to `.env.schema` too, in the same section. When the variable is a key of a host, bind it to that host with `@proxy(domain="…")` and add its name to the list of `env -u` in `scripts/proxy.sh`. A test of `tests/contracts.test.ts` compares the two files and the list.
- The proxy stops an accidental exposure of a key. It does not stop a process that reads the password store on the same machine.

docs/setup.md, "The keys of the providers in a password store", has the details.
