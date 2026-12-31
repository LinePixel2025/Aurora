/* global process, require */
/* eslint-disable @typescript-eslint/no-require-imports */
const { app } = require('electron')
if (process.type !== 'browser' || !process.argv.some((arg) => arg.startsWith('--dir=')))
  throw new Error('Missing isolated matrix directory')
app.disableHardwareAcceleration()
app
  .whenReady()
  .then(() => import('./upgrade-crash-fixture.mjs'))
  .then(() => app.exit(0))
  .catch((error) => {
    console.error(error)
    app.exit(1)
  })
