import { createApp } from 'vue'
import App from './App.vue'
import '@aurora/shared/browser/theme.css'
import './scroll-edges.css'
import { bootstrapApp } from '../shared/bootstrap.js'

const app = createApp(App)
await bootstrapApp(app, {
  trackWindows: true,
  trackModes: true,
  trackSettings: true,
  trackPlugins: true,
})
app.mount('#app')
