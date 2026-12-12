<template>
  <view class="frame">
    <view class="seal">粤</view>
    <text class="eyebrow">小粤 · 独立试用</text>
    <text class="title">今天的钱花在哪？</text>
    <text class="hint">选一本合成账本，试试向小粤提问或记一笔。改动仅保存在这台设备，请勿填写真实账单。</text>
    <view class="books">
      <button class="main" @tap="enter('sample-a')">进入演示账本 A</button>
      <button @tap="enter('sample-b')">进入空白账本 B</button>
    </view>
    <text v-if="error" class="alert">{{ error }}</text>
    <text class="hint">离开后需重新进入。这里没有连接校园账号或云端模型。</text>
  </view>
</template>

<script setup>
import { ref } from 'vue'
import { onShow } from '@dcloudio/uni-app'
import { activate, revoke } from '../demo-session'
const error = ref('')
onShow(revoke)
function enter(book) {
  error.value = ''
  if (typeof BigInt !== 'function' || !Array.prototype.flatMap || !Object.fromEntries || !String.prototype.normalize) {
    error.value = '当前运行环境无法精确计算，请更新微信或使用独立应用。'
    return
  }
  activate(book)
  uni.navigateTo({ url: '/subledger/index', fail() { revoke(); error.value = '无法打开记账页，请返回重试。' } })
}
</script>

<style scoped>
.seal { margin: 84rpx 0 48rpx; width: 124rpx; background: #54398c; color: #ffeaf5; font-size: 60rpx; border-radius: 38rpx; font-weight: 700; text-align: center; line-height: 124rpx; }
.books { margin: 64rpx 0 36rpx; }
.books button { margin-bottom: 22rpx; }
</style>
