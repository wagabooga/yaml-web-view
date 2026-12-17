# agent-os status page

![The status page: counts across projects, what needs me, and one project's plan](docs/screenshot.png)

## What this is

A local, read-only page that shows where my agent-os projects stand.

agent-os is my Claude Code plugin of skills and agents. It takes work from an idea to a release, and keeps all of its state in plain files inside each project: a plan, tasks files, and run logs. This page reads those files on every load and shows, per project:

- the plan's steps, done or open
- every task in every tasks file, with its status
- what is waiting on me, and which file says so

**Why I built it.** The state of several projects is spread over many files and branches. I wanted one screen that answers three questions without opening any of them:

- **Open tasks:** tasks not yet accepted or dropped.
- **Blocked:** tasks a builder stopped on, which only I can clear.
- **Needs you:** tasks parked for a decision or a manual check, plus decisions the plan says must be made before its next step.

The page never writes to a project. Every agent-os file has one owning skill, and this is only a window onto them.

It is one Node file with no build step and nothing to install; the one library it uses is copied into `vendor/`.

This repo is a showcase of that feature, not a packaged tool.

## How to run it

It needs Node. From this folder:

```bash
node server.js
```

Then open <http://localhost:4747>. It answers only on the machine it runs on. Reload the page to read the files again.

## Personal setup and configuration notes

- **Project list.** Copy `projects.example.txt` to `projects.txt` and list one project folder per line. `projects.txt` stays out of the repo.
- **A one-word command.** `yamlweb` starts the page from any folder once a copy of it sits in a folder the terminal searches, such as `/opt/homebrew/bin`. It holds the path to this folder; change that line if the folder moves.
- **Double-click.** `start.command` starts the page from Finder and opens it in the browser.
- **Start at sign-in.** `login-item/` holds a macOS launch agent file. It is off unless copied into `~/Library/LaunchAgents` and loaded with `launchctl bootstrap gui/$(id -u) <that file>`. It names fixed paths to Node and to this folder.
- **Changing the program.** Project files and `projects.txt` are read on every load. `server.js` is read once, so restart the page after changing it.
