<script setup lang="ts">
import { ref } from 'vue'
import { provideTheme } from '@echolab-auto/ui-frame/composables/useTheme'

const { isDark } = provideTheme()
const themeValue = ref(isDark.value)
</script>

<template>
  <div class="probe" :data-theme="themeValue ? 'dark' : undefined">
    <NeumorphismCard :elevation="2" radius="18">
      <h1>EchoTeam 客户端骨架</h1>
      <p>ui-frame 组件加载成功。</p>
      <NeumorphismButton variant="raised" @click="themeValue = !themeValue">
        切换主题
      </NeumorphismButton>
      <NeumorphismStatusDot status="online" :size="10" />
    </NeumorphismCard>
  </div>
</template>

<style scoped lang="scss">
.probe {
  display: grid;
  place-items: center;
  height: 100%;
}
</style>
