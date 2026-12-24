// 表のマスとは別の形：
//   E14（下の端のクランプ）のまれな形（中身が枠より低くなる）と、人の入力から 1 秒以内（Q-523）。
//   S10 で、知らせの丸の上のホイール（L-109）。
//   E18（もう一度送る）を、押してもボタンにフォーカスが移らない形（Safari。Q-522）で。
import { registerClampForms, registerNoticeWheel, registerPressForms } from './test/hideMatrix.tsx'

registerClampForms(['S3', 'S7', 'S11', 'S12', 'S17', 'S22'])
registerPressForms(['S17', 'S18'])
registerNoticeWheel()
