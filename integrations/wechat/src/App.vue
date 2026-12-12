<script>
import { revoke } from './demo-session'
export default { onHide() { revoke() } }
</script>
<style>
/* #ifdef H5 */
body::before, body::after, uni-app::before, uni-app::after { animation: none !important; }
.uni-page-head-shadow-grey::after { background-image: none !important; }
/* #endif */
page { background: #f7f5fa; color: #251e33; font-size: 30rpx; }
.frame { max-width: 580px; padding: 36rpx 32rpx 96rpx; margin: auto; }
.eyebrow { font-size: 26rpx; color: #67489b; font-weight: 600; }
.title { display: block; font-size: 46rpx; font-weight: 700; line-height: 1.3; margin: 20rpx 0; }
.hint { font-size: 26rpx; line-height: 1.6; color: #655d73; display: block; }
button { background: #ede7f6; color: #523485; font-size: 29rpx; margin: 0; padding: 0 24rpx; min-height: 84rpx; border-radius: 20rpx; font-weight: 600; line-height: 84rpx; }
button::after { border: none; }
button.main { background: #54398c; color: #fff; }
button.quiet { background: transparent; padding: 0; }
.alert { color: #aa2f56; font-size: 26rpx; display: block; margin: 16rpx 0; }
</style>
