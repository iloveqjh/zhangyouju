<template>
  <view class="frame">
    <view class="top">
      <text class="eyebrow">小粤 · {{ bookLabel }} · 本机试用</text>
      <button class="quiet" @tap="leave">退出账本</button>
    </view>
    <template v-if="available">
      <view v-if="!draft" class="composer">
        <input v-model="question" maxlength="200" confirm-type="send" placeholder="记一笔 午餐 18，或问本月支出" @confirm="send($event.detail.value)" />
        <button class="main" @tap="send(question)">发送</button>
      </view>
      <view v-if="!draft" class="topics">
        <button @tap="run('本月支出')">本月支出</button>
        <button @tap="run('和上月比')">与上月比</button>
        <button @tap="run('最近三个月餐饮支出')">近三月餐饮</button>
      </view>
      <text v-if="feedback" class="hint">{{ feedback }}</text>
      <view v-if="draft" class="box">
        <text class="eyebrow">核对草稿 · {{ draft.kind }}</text>
        <text class="title">¥{{ draft.amount }}</text>
        <text class="line">{{ draft.merchant }}</text>
        <text class="hint">{{ draft.date }} · 现金</text>
        <picker :range="draft.categories" :value="draft.index" @change="select">
          <view class="category">分类　{{ draft.categories[draft.index] }}　›</view>
        </picker>
        <view v-if="draft.duplicate" class="duplicate">
          <text class="alert">今天已有同商户、同方向、同金额的记录。</text>
          <checkbox-group @change="acceptDuplicate">
            <label><checkbox value="another" color="#54398c" :checked="another" />我已核对，这是另一笔</label>
          </checkbox-group>
        </view>
        <view class="buttons">
          <button @tap="cancel">取消</button>
          <button class="main" :disabled="draft.duplicate && !another" @tap="save">确认记账</button>
        </view>
      </view>
      <view v-if="result" class="box">
        <view class="hero">
          <text>{{ result.title }}</text>
          <text class="title">¥{{ result.amount }}</text>
          <text v-for="date in result.dates" :key="date" class="date">{{ date }}</text>
        </view>
        <view class="top"><text>相关流水</text><text class="hint">{{ result.entries.length }} 笔</text></view>
        <view v-for="tx in visible" :key="tx.id" class="item">
          <view><text>{{ tx.name }}</text><text class="hint">{{ tx.date }}</text></view>
          <text>¥{{ tx.amount }}</text>
        </view>
        <button v-if="limit < result.entries.length" class="quiet" @tap="limit += 20">更多流水</button>
      </view>
    </template>
    <text v-if="error" class="alert">{{ error }}</text>
    <button v-if="!available" @tap="leave">返回选择账本</button>
  </view>
</template>

<script setup>
import { ref, computed } from 'vue'
import { onHide, onShow, onUnload } from '@dcloudio/uni-app'
import { identity, revoke } from '../demo-session'
import { openChannel } from './channel.mjs'

const bookLabel = ref('演示账本')
const question = ref('')
const result = ref(null)
const draft = ref(null)
const another = ref(false)
const available = ref(false)
const error = ref('')
const feedback = ref('')
const limit = ref(20)
const visible = computed(() => result.value?.entries.slice(0, limit.value) || [])
let channel
function day() {
  const now = new Date()
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, '0')).join('-')
}
function reset() {
  channel?.close()
  channel = undefined
  available.value = false
  another.value = false
  question.value = error.value = feedback.value = ''
  result.value = draft.value = null
  bookLabel.value = '演示账本'
}
function leave() {
  reset()
  revoke()
  uni.reLaunch({ url: '/pages/index' })
}
onHide(reset)
onUnload(reset)
onShow(() => {
  reset()
  try {
    channel = openChannel({ identity, day, storage: {
      getStorageSync: key => uni.getStorageSync(key),
      setStorageSync: (key, value) => uni.setStorageSync(key, value),
    } })
    bookLabel.value = identity().book === 'sample-a' ? '合成账本 A' : '合成账本 B'
    available.value = true
    run('本月支出')
  } catch (e) { error.value = e.message }
})
function run(input) {
  if (!channel || draft.value) return
  another.value = false
  question.value = feedback.value = error.value = ''
  result.value = draft.value = null
  limit.value = 20
  try {
    const turn = channel.ask(input)
    if (turn.draft) draft.value = turn.draft
    else result.value = turn
  } catch (e) { error.value = e.message }
}
function send(value) {
  if (typeof value === 'string' && value.trim()) run(value.trim())
}
function acceptDuplicate(event) {
  if (draft.value?.duplicate) another.value = event.detail.value.includes('another')
}
function select(event) {
  if (draft.value) draft.value.index = Number(event.detail.value)
}
function cancel() {
  if (!channel || !draft.value) return
  channel.cancel()
  draft.value = null
  run('本月支出')
}
function save() {
  if (!draft.value) return
  const kind = draft.value.kind
  try { channel.confirm(draft.value.index, another.value) }
  catch (e) { error.value = e.message; return }
  draft.value = null
  run(kind === '收入' ? '本月收入' : '本月支出')
  feedback.value = '已保存到本机演示账本'
}
</script>

<style scoped>
.top, .composer, .buttons, .topics, .item { display: flex; align-items: center; justify-content: space-between; gap: 10rpx; }
.top { min-height: 80rpx; font-weight: 600; }
.composer input { background: white; height: 84rpx; padding: 0 20rpx; font-size: 27rpx; flex: 1; min-width: 0; border-radius: 18rpx; }
.topics { margin: 16rpx 0 30rpx; }
.topics button { font-size: 26rpx; padding: 0 6rpx; flex: 1; min-height: 74rpx; line-height: 74rpx; }
.box { border-radius: 28rpx; padding: 28rpx; background: white; margin-top: 20rpx; overflow-wrap: anywhere; }
.hero { background: #503781; color: white; margin: -28rpx -28rpx 10rpx; border-radius: 28rpx 28rpx 0 0; padding: 34rpx; }
.title { font-size: 56rpx; font-variant-numeric: tabular-nums; }
.date { display: block; font-size: 26rpx; line-height: 1.5; color: #f9e9ff; }
.item { border-top: 1px solid #eeeaf4; padding: 22rpx 0; }
.item > view { flex: 1; min-width: 0; }
.item > text { max-width: 58%; font-weight: 600; }
.line { display: block; margin: 12rpx 0; }
.category { margin: 25rpx 0; background: #f7f5fa; padding: 22rpx; border-radius: 15rpx; }
.buttons button { flex: 1; }
.buttons button[disabled] { color: #655d73; background: #eeeaf4; }
.duplicate label { display: flex; align-items: center; min-height: 88rpx; margin-bottom: 20rpx; }
</style>
