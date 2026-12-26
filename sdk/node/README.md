# prioby

The [Prioby](https://github.com/kalyanChowdary2000/prioby-profiler) SDK for Node.js (20 or newer) and Bun. It names the function that started each database query, HTTP request and file sync, reports live memory (heap total only under Bun), and under Bun the CPU time of each JavaScript function, async arrow functions and route handlers included. It sends them to your Parca server. No dependencies, and no code changes.

You need a Parca server and the Prioby page, where you look at the data: [how to install them](https://github.com/kalyanChowdary2000/prioby-profiler#install). An app shows up there about 10 seconds after its first calls.

```sh
npm install prioby

export PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://<parca-host>:7070 PRIOBY_SERVICE=my-app
node --require prioby server.js
```

With Bun, the same after `bun add prioby`, and the last line is

```sh
BUN_JSC_useSamplingProfiler=1 BUN_JSC_useTailCalls=0 bun --preload prioby server.ts
```

Start the app in the folder that has `node_modules`. In a monorepo, install the package in the app's own folder, under `dependencies`. If you cannot change the start command, use the environment, with the full path and **after** the install step of an image (with the name alone, `node` stops in any other folder, and `bun` stops too or downloads the package from npm at each start):

```sh
NODE_OPTIONS="--require /app/node_modules/prioby/index.cjs"
BUN_OPTIONS=--preload=/app/node_modules/prioby/index.cjs
```

Bun also needs the two `BUN_JSC_…` variables above.

The app prints one line when the SDK is on: `prioby: sdk … on, sending to …`. Without `PRIOBY_SDK_ENABLED=1` it does nothing.

`prioby@next` is the latest commit on `main`, for testing; the default is the latest release.

Settings, supported libraries and cost: [guide](https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/docs/sdk/node.md).
