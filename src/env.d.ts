/// <reference types="vite/client" />

// 兜底声明：仅用于非 vue-tsc 场景（例如纯 tsc 处理 .ts 文件时 import '*.vue'）。
// vue-tsc 会直接解析 SFC 本体，因此这里的泛型参数故意取宽松结构，
// 但不用 `any`——strict 模式下源码里不应出现 any。
declare module '*.vue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>
  export default component
}

// 构建期注入（见 vite.config.ts 的 `define`）。
// 声明成字面量类型会让每个引用点都变成独立的字面量，反而不好比较，
// 所以这里就是 string。
declare const __APP_VERSION__: string
declare const __APP_BUILD__: string
