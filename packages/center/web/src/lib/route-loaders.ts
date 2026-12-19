/**
 * 视图动态加载器（单源）：App 的 defineAsyncComponent 与导航预取共用。
 * 禁止静态 import 视图 —— 官网首包不能带 ECharts / Markdown / 管理端。
 */
import type { RouteName } from '../router'

export const ROUTE_LOADERS = {
  home: () => import('../views/LandingView.vue'),
  login: () => import('../views/LoginView.vue'),
  account: () => import('../views/AccountView.vue'),
  device: () => import('../views/DeviceView.vue'),
  console: () => import('../views/ConsoleView.vue'),
  usage: () => import('../views/UsageView.vue'),
  automations: () => import('../views/AutomationsView.vue'),
  files: () => import('../views/FilesView.vue'),
  admin: () => import('../views/AdminView.vue'),
  marketplace: () => import('../views/MarketplaceView.vue'),
  pluginsAdmin: () => import('../views/PluginsAdminView.vue'),
  plugin: () => import('../views/PluginPanelView.vue'),
} satisfies Record<RouteName, () => Promise<unknown>>

/** 预取目标页 chunk：失败静默（真正挂载时还会再 import 一次并显示加载态）。 */
export function preloadRoute(name: RouteName): void {
  void ROUTE_LOADERS[name]().catch(() => undefined)
}
