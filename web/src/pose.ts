import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision'
import wasmLoaderPath from '../../node_modules/@mediapipe/tasks-vision/wasm/vision_wasm_internal.js?url'
import wasmBinaryPath from '../../node_modules/@mediapipe/tasks-vision/wasm/vision_wasm_internal.wasm?url'

export async function referencePoints(image: HTMLImageElement) {
  if (!await FilesetResolver.isSimdSupported()) throw new Error('浏览器暂不支持识别参考图，可使用手动拍照')
  const detector = await PoseLandmarker.createFromOptions({ wasmLoaderPath, wasmBinaryPath }, {
    baseOptions: { modelAssetPath: '/pose/pose_landmarker_lite.task' },
    runningMode: 'IMAGE', numPoses: 2,
  })
  try {
    const { landmarks } = detector.detect(image)
    if (landmarks.length !== 1) throw new Error('参考图需有一名清晰可见的示范者')
    const edge = Math.max(image.naturalWidth, image.naturalHeight)
    const width = image.naturalWidth / edge
    const height = image.naturalHeight / edge
    const visible = [11, 12, 13, 14, 15, 16].flatMap((index) => {
      const point = landmarks[0][index]
      if (!point || point.visibility < 0.6 || point.x < 0 || point.x > 1 || point.y < 0 || point.y > 1) return []
      return [[index, { x: point.x * width + (1 - width) / 2, y: point.y * height + (1 - height) / 2 }]] as const
    })
    return { points: Object.fromEntries(visible), markers: visible.map(([index]) => ({
      index, x: landmarks[0][index].x, y: landmarks[0][index].y,
    })) }
  } finally { detector.close() }
}
