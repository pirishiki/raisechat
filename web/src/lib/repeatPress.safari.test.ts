// 場面の表（repeatPress.matrix.test.ts）を、Safari の合図の形でも全部流す。Safari の指の click は、番号も種類も、指の押し始めとちがう。
process.env.SHAPE = 'safari'
await import('./repeatPress.matrix.test.ts')

export {}
