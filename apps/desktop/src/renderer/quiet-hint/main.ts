import { createApp } from 'vue'
import App from './App.vue'
import '@aurora/shared/browser/theme.css'
import { startQuietHintAppearance } from './settings.js'

startQuietHintAppearance()

createApp(App).mount('#app')
