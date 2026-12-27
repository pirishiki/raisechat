package testwait_test

// 同じ理由が何度も出るものは、ここに名前をつけてまとめる。
const (
	// reasonPollGap は、鍵の待ちなどが「見える」まで状態を見直す間（Sleep・Ticker）。
	reasonPollGap = "見直しの間（待っている状態が見えるまでくり返し見る間隔）。ループの見切りは testwait で、この長さは合否に使わない（Q-275）"

	// reasonOrder は、時刻の前後を作る Sleep。
	reasonOrder = "時刻の前後を作る Sleep（あとで作る行の日時が、前の行より確実にあとになるように。眠りは指定より短くならないので、遅い PC でも前後は逆にならない。Q-268・Q-276）"

	// reasonDateValue は、日時の値を作る・比べる Add（待ちでも、かかった長さの上限でもない）。
	reasonDateValue = "日時の値を作る・比べる（DB に入れる日時・製品が決める期限の値の確かめ・テストの進められる時計）。待つためでも、かかった長さで合否を決めるためでもない（Q-276）"

	// reasonJitter は、わざと競争させる揺らし。
	reasonJitter = "わざと競争させる揺らし（2 つの操作の始めをずらし、どちらが先の回もどちらが後の回も作る。ずれ方は結果の合否に使わず、どの順でも同じ決まりを確かめる）"

	// reasonValueOnly は、計算するだけの製品の関数・項目へ、長さを値として渡すもの（Q-552 で数えるようになった形）。
	reasonValueOnly = "待ちではない。長さを、計算するだけの製品の関数・項目へ値として渡す（表を作る・数える・古さの境目や期限の日時を作る・設定の値を確かめる）。渡った先で眠る・打ち切る使い方はない（Q-552・L-72 で中身を読んで確かめた）"

	// reasonGiveUpWindow は、見切りの長さを、製品の時間の枠・待ちの上限として渡すもの。
	reasonGiveUpWindow = "見切り（testwait.GiveUp）を、製品の時間の枠・待ちの上限として渡す。本物の時間では切れない長さで、合否には使わない。打ち切りの場面は、試しの枠の Expire（Q-550）か出来事で作る"

	// reasonSooner は、製品の定期の動きの間隔を縮めて、早く起こすだけのもの。
	reasonSooner = "製品の定期の動きの間隔を縮めて、早く起こすだけ。起きるのは見切り（testwait）まで待つので、遅い PC で遅れても落ちない（短い時間の中で成功しないといけない動きはない。L-72 で読んで確かめた）"
)

// timingAllowed は、時間で待つ書き方を許す一覧（要件定義書の Q-276）。
// 許してよいのは：Q-268 で許した下限、Q-268 の ①（まちがいの側を大きくし、線をその半分に置く）・②（正しい作りの 10 倍以上か
// 10 秒以上長い線）、時刻の前後を作るための Sleep（眠りが短くなることはないので、遅い PC で壊れない）、わざと競争させる揺らし、
// 見直しの間（見切りは testwait）、テストの対象そのものが時間を扱うもの。
// 「来ない」を時間で決める・Sleep で起きるのを待つ・見切りを testwait 以外で書く、は許さない。
var timingAllowed = []timingAllow{
	// --- auth ---
	{"internal/auth/failures_scene_test.go", "deadlineHook.ProcessHook", "until", 1,
		"Redis への頼みに付いた期限の残りを記録する。頼むまでに遅れると短くなるだけで、長くなることはないので、「決めた長さ以下」の確かめは、混んだ PC でも正しい作りで落ちない（Q-686）"},
	{"internal/auth/failures_scene_test.go", "TestTurnA7FullWarnLimited", "sleep", 1,
		"時刻の前後を作る Sleep：知らせの間（warnFull.every）を 50 ミリ秒にし、60 ミリ秒眠って「間を過ぎた」状態を作る。眠りは短くならないので、遅い PC でも間は必ず過ぎる（Q-268 の下限）"},
	{"internal/auth/failures_scene_test.go", "TestTurnBWaitTimeout", "since", 1,
		"下限だけ：turnWait（200 ミリ秒）より短く返したら落とす（Q-268 の下限。製品は計り始めよりあとに「今＋turnWait」を締め切りにするので、正しい作りがこれより早く返ることはない）。上限では見ない"},
	{"internal/auth/failures_review_test.go", "TestRecordTimesAreRoundedUp", "add", 3, reasonDateValue + "。止める時刻（決めた時刻＋止める長さ）を作り、切り上げで早くなっていないかを見る"},
	{"internal/auth/failures_review_test.go", "waitTurnTaken", "sleep", 1, reasonPollGap + "（Login が札を取るまで。Redis を休みなく読まない）"},
	{"internal/auth/failures_scene_test.go", "TestTurnD0TurnHasTTL", "durpass", 2, "待ちではない。札の期限を先に longWait（見切りの 10 倍）へ縮める（Redis の PExpire へ渡す）前準備と、札を取る台本へ製品の札の期限（turnTTL）をミリ秒で渡す所で、合否は「台本のあとで、縮めた長さより長くのびたか」で決める。テストの間に切れない長さ（Q-686）"},
	{"internal/auth/failures_scene_test.go", "TestTurnDStaleTurnCannotWrite", "unix", 1, reasonDateValue + "。Redis の記録に入れる「最後に間違えた時刻」（マイクロ秒の数）を作る"},
	{"internal/auth/failures_scene_test.go", "TestUnreadableRecordIsUnavailable", "unix", 1, reasonDateValue + "。Redis の記録に入れる「最後に間違えた時刻」（マイクロ秒の数）を作る"},
	{"internal/auth/service_test.go", "TestCleanup", "add", 2, reasonDateValue + "。片づけの境目の前後の期限を、進められる時計から作る"},
	{"internal/auth/service_test.go", "TestExpiredSessionIsRejectedBeforeCleanup", "add", 1, reasonDateValue + "。もう切れた期限（進められる時計の 1 秒前）を DB に入れる"},
	{"internal/auth/service_test.go", "TestRunLoop", "add", 2,
		reasonDateValue + "。1 回の作業の期限が「作る前の時刻＋1 分」以上・「作ったあとの時刻＋1 分」以下かを見る（値を前後の時刻ではさむので、遅い PC でも正しい作りは外れない）"},
	{"internal/auth/service_test.go", "TestRunLoop", "sub", 1, "失敗の文に、作業の期限までの残りを出すだけ（合否には使わない）"},
	{"internal/auth/service_test.go", "TestSessionExpiryAndRenewal", "add", 2, reasonDateValue + "。のびた期限が「進められる時計＋ログインの長さ」と同じかを見る"},
	{"internal/auth/service_test.go", "clock.Advance", "add", 1, reasonDateValue + "（テストの進められる時計そのもの）"},
	{"internal/auth/service_test.go", "TestSleepCtx", "since", 1,
		"下限だけ：sleepCtx（テストの対象そのもの）が、指定した 20 ミリ秒より短く返ったら落とす（Q-268 の下限）。上限では見ない"},

	// --- channel ---
	{"internal/channel/service_test.go", "TestS25InviteAndKickRace", "durconv", 1, reasonJitter + "。キックの始めを 400 マイクロ秒ずつずらす（回ごとに 0〜4.4 ミリ秒）"},
	{"internal/channel/service_test.go", "TestS25InviteAndKickRace", "sleep", 1, reasonJitter},
	{"internal/channel/service_test.go", "tWaitBlockedBy", "sleep", 1, reasonPollGap + "（鍵の待ちが pg_blocking_pids に見えるまで。DB を休みなく読まない）"},

	// --- userlimit ---
	{"internal/userlimit/userlimit_test.go", "(top)", "durpass", 3, reasonValueOnly + "。操作の回数の、手で進める時計を進める（状態を作る）"},
	{"internal/userlimit/userlimit_test.go", "TestMatrix", "durpass", 1, reasonValueOnly + "。手で進める時計の今を、片づけへ渡す"},
	{"internal/userlimit/userlimit_test.go", "TestRandomMix", "durconv", 2, reasonValueOnly + "。手で進める時計を進める長さを、乱数で作る"},
	{"internal/userlimit/userlimit_test.go", "TestRandomMix", "durpass", 3, reasonValueOnly + "。手で進める時計を進める長さを、乱数で作る・片づけへ渡す"},

	// --- httpapi ---
	{"internal/httpapi/user_limits_matrix_test.go", "TestUserLimitRealClock", "sleep", 1, reasonPollGap},
	{"internal/httpapi/user_limits_matrix_test.go", "ulClock.add", "durpass", 1, reasonValueOnly + "。操作の回数の、手で進める時計そのもの"},
	{"internal/httpapi/user_limits_matrix_test.go", "ulClock.now", "durconv", 1, reasonValueOnly + "。操作の回数の、手で進める時計そのもの"},
	{"internal/httpapi/auth_test.go", "TestSessionCookieIsRenewed", "add", 1, reasonDateValue + "。のびた Cookie の期限が「進められる時計＋ログインの長さ」と同じかを見る"},
	{"internal/httpapi/auth_test.go", "testClock.Advance", "add", 1, reasonDateValue + "（テストの進められる時計そのもの）"},
	{"internal/httpapi/auth_test.go", "TestSignupSetsSessionCookie", "until", 1,
		"Cookie の期限の値の確かめ：期限が約 30 日後（前後 1 分のずれはよい）。速さの上限ではなく、サーバーが決める期限の値を見る。Q-268 の下限・上限の形ではない"},
	{"internal/httpapi/invite_test.go", "TestInviteAPICreateListRevoke", "until", 1,
		"リンクの期限の値の確かめ：expires_at が約 7 日後（前後 2 分のずれはよい）。速さの上限ではなく、サーバーが決める期限の値を見る"},
	{"internal/httpapi/lock_order_extra_test.go", "TestLkxCancelWhileWaitingOnMemberRow", "sleep", 1, reasonPollGap},
	{"internal/httpapi/lock_order_member_test.go", "lkmNoWait", "ticker", 1, reasonPollGap + "。待ちが見えたらすぐ落とす"},
	{"internal/httpapi/lock_order_owner_test.go", "lkwCancelWhileWaiting", "sleep", 1, reasonPollGap},
	{"internal/httpapi/members_test.go", "TestMembersDoublePress", "sleep", 1,
		"時刻の前後を作る Sleep：2 回目が kicked_at を書き換えていれば日時が変わって見つかるように、20 ミリ秒空ける。" + reasonOrder},
	{"internal/httpapi/members_test.go", "TestMembersInviteAfterKickAndLeave", "sleep", 1, reasonOrder},
	{"internal/httpapi/members_test.go", "TestMembersRaceKickSamePerson", "sleep", 1,
		"時刻の前後を作る Sleep：3 回目のキックが kicked_at を書き換えていれば日時が変わって見つかるように、10 ミリ秒空ける。" + reasonOrder},
	{"internal/httpapi/members_test.go", "memEnv.memRejoin", "sleep", 1, reasonOrder},
	{"internal/httpapi/members_test.go", "memOrdered", "sleep", 1, reasonPollGap},
	{"internal/httpapi/message_edit_test.go", "edxHolder.start", "sleep", 1, reasonPollGap},
	{"internal/httpapi/realtime_test.go", "rtClient.pollFor", "timer", 1,
		"引数 until は、呼び出し側が rtGiveUp()（testwait の見切りの時刻）で作る。この関数は、その時刻までのタイマーを作るだけで、短い until を渡す呼び出しはない（全部 rtGiveUp）"},
	{"internal/httpapi/realtime_test.go", "rtClient.pollFor", "until", 1,
		"同上：見切りの時刻までの残りでタイマーを作る。合否には使わず、知らせが来る・線が閉じる・見切りのどれかで返る"},
	{"internal/httpapi/realtime_test.go", "waitHubCount", "sleep", 1, reasonPollGap + "（Hub の線の数が want になるまで。見切りは rtGiveUp）"},
	{"internal/httpapi/search_refresh_test.go", "TestSearchRefreshR11SameMoment", "sleep", 1, reasonPollGap + "（読み直しの回数が決めた数になるまで）"},
	{"internal/httpapi/search_test.go", "srchPause.pause", "sleep", 1,
		"時計を進める Sleep：段 1 で時計が進むのを待ち、段ごとに時間の枠を作り直す作りなら枠の終わりがずれるようにする。眠りは短くならないので、遅い PC でも時計は必ず進む（Q-268 の下限。見切りは testwait）"},

	// --- invite ---
	{"internal/invite/lock_boundary_test.go", "lkmJoinAtExpiry", "sleep", 1, reasonPollGap},
	{"internal/invite/service_test.go", "TestScene14LeftUserRejoins", "add", 1, reasonDateValue + "。入り直した日時が、前の日時＋24 時間よりあとかを見る（DB の日時を書き換えて作った値）"},
	{"internal/invite/service_test.go", "TestScene1CreateAndList", "add", 1, reasonDateValue + "。リンクの期限が「作る前の時刻＋7 日」の前後 2 分以内かを見る（DB の時計と手元の時計のずれの分。期限の値の確かめで、速さの上限ではない）"},
	{"internal/invite/service_review_test.go", "waitLocked", "sleep", 1, reasonPollGap},
	{"internal/invite/recent_edge_test.go", "TestCreateDuplicateEdge", "add", 2, reasonDateValue + "。「今」として渡す日時を、作った日時のちょうど 10 分あとと、その 100 万分の 1 秒あとにする（10 分の境目。U-08）"},

	// --- lockorder（L-85：鍵の順を決める道具の共通の部品） ---
	{"internal/lockorder/lockorder_test.go", "loWaitSeen", "sleep", 1, reasonPollGap},
	{"internal/lockorder/lockorder_test.go", "TestLoTwoConnsForOneStepRefused", "sleep", 1, reasonPollGap + "。2 つの待ちが見えるまで"},
	// --- membership ---
	{"internal/membership/membership_test.go", "TestStatusAndKickedAt", "add", 1, reasonDateValue + "。キックされた日時（1 時間前）を作って DB に入れる"},
	{"internal/membership/membership_test.go", "holder.noWait", "ticker", 1, reasonPollGap + "。待ちが見えたらすぐ落とす"},
	{"internal/membership/membership_test.go", "holder.waitBlocked", "sleep", 1, reasonPollGap},

	// --- message ---
	{"internal/message/cleanup_lease_test.go", "TestCleanupLoopRunsAtStart", "sleep", 1, reasonPollGap + "（起動したら片づけが動くまで。見切りは testwait）"},
	{"internal/message/dm_send_test.go", "dmsWaitFor", "sleep", 1, reasonPollGap},
	{"internal/message/conv_event_test.go", "convEventE22", "durpass", 1, "待ちではない。送る前の添付の片づけに「90 年より古いもの」と渡す境目（自分の 1 件だけを 100 年前にして、ほかのテストの添付を消さないため）"},
	{"internal/message/convread_cut_test.go", "TestConvReadCutAspects", "durpass", 1, "待ちではない。送る前の添付の片づけに「90 年より古いもの」と渡す境目（自分の 20 件だけを 100 年前にして、ほかのテストの添付を消さないため）"},
	{"internal/message/conv_event_test.go", "convEventT10", "ticker", 1, reasonPollGap + "。待ちが見えたらすぐ落とす"},
	{"internal/message/conv_shape_test.go", "convShapeB12", "add", 2, reasonDateValue + "。返信の時刻を、番号の順と逆になるように、決めた日時から作って DB に入れる"},
	{"internal/message/conv_shape_test.go", "convShapeB12", "durconv", 1, reasonDateValue + "。上の、1 時間ずつ前の時刻を作るため"},
	{"internal/message/edit_scene_test.go", "edHolder.noWait", "ticker", 1, reasonPollGap + "。待ちが見えたらすぐ落とす"},
	{"internal/message/edit_scene_test.go", "edHolder.waitSeen", "sleep", 1, reasonPollGap + "。start と atcStart が使う（L-85）"},
	{"internal/message/public_test.go", "TestPubSendWhileDeleting", "sleep", 1, reasonPollGap + "（5 件入るまで。見切りは testwait）"},
	{"internal/message/public_test.go", "TestPubSendWhileLeaving", "sleep", 1, reasonPollGap + "（5 件入るまで。見切りは testwait）"},
	{"internal/message/service_review_test.go", "TestSendGoesThroughWhenKickIsRolledBack", "sleep", 1, reasonPollGap},
	{"internal/message/service_review_test.go", "TestSendWaitingForLockIsRejectedAfterRemoval", "sleep", 1, reasonPollGap},
	{"internal/message/service_review_test.go", "TestSendWaitsForKickAndIsRejected", "sleep", 1, reasonPollGap},
	{"internal/message/service_review_test.go", "rvwNoWait", "ticker", 1, reasonPollGap + "。待ちが見えたらすぐ落とす"},
	{"internal/message/q397_test.go", "TestQ397RX03BatchCutOrFails", "sleep", 1, reasonPollGap + "。仕掛けが動いた印（連番）が見えるまで見直す"},
	{"internal/message/q397_test.go", "TestQ397RX03BatchCutOrFails", "sqlwait", 1,
		"打ち切りを起こすための、仕掛け（トリガー）の中の SQL の眠り。印が見えたら呼び出しの札を打ち切るので、眠りは途中で終わる。長さは合否に使わない（20 秒は、打ち切りより先に眠りが終わらないための余り）"},
	{"internal/message/service_test.go", "TestSendWhileBeingRemoved", "durconv", 1, reasonJitter + "。外す始めを 0〜3 ミリ秒ずらす（1 通目が送れた目印のあと）"},
	{"internal/message/service_test.go", "TestSendWhileBeingRemoved", "sleep", 1, reasonJitter},
	{"internal/message/thread_test.go", "thrOrdered", "sleep", 1, reasonPollGap},
	{"internal/message/unread_form_test.go", "TestUnreadFormsT4Fail", "sqlwait", 2,
		"DB が時間で打ち切ったときの、読みの答えを見るため。打ち切られる読みは、終わるまで放さない鍵で止めてあるので、長さは合否に使わない（1 つは、次の読みの前に元へ戻す文）"},
	{"internal/message/unread_form_test.go", "unreadWaitSeen", "sleep", 1, reasonPollGap},
	{"internal/message/unread_more_test.go", "TestUnreadCannotRaces", "durconv", 1, reasonJitter + "。どちらかの始めを 0〜2.2 ミリ秒ずらす"},
	{"internal/message/unread_more_test.go", "TestUnreadCannotRaces", "sleep", 1, reasonJitter},
	{"internal/message/unread_walk_test.go", "TestUnreadRows", "durpass", 1, reasonValueOnly + "。送らなかった添付の古さの境目（8 年。自分の分だけを 9 年前にして、ほかのテストの行は消さない）"},

	// --- db・httpapi・reqctx（L-47：呼び出しが途中で打ち切られたときの確定。Q-282・Q-284） ---
	{"internal/db/commit_entry_test.go", "deadlineIsNowPlus", "add", 2,
		reasonDateValue + "。AfterCommit・KeepGoing の期限が「作る前の時刻＋長さ」以上・「作ったあとの時刻＋長さ」以下かを見る（値を前後の時刻ではさむので、遅い PC でも正しい作りは外れない。Q-268 の TestRunLoop と同じ形）"},
	{"internal/db/commit_entry_test.go", "shorten", "durpass", 1,
		"待ちではない。確定の期限 15 秒を 30 ミリ秒に縮める（db.WithCommitWindowForTests）。本物の 15 秒を待たないため。合否は、縮めた期限が切れたときのエラーの種類（ErrCommitWindow で、打ち切りを含まない）で決め、かかった長さでは決めない（Q-268）"},
	{"internal/db/commit_entry_test.go", "TestWithCommitWindowFuncForTestsNotAskedByRollbackOrKeepGoing", "durpass", 1,
		"待ちではない。KeepGoing に渡す期限（1 分）。合否は「テスト用の長さの関数が聞かれない・作った札が切れていない」で決め、長さでは決めない（L-71）"},
	{"internal/db/commit_entry_test.go", "keepFor", "durpass", 1,
		"待ちではない。KeepGoing の期限に、見切り（testwait.GiveUp）と同じ長さを渡す。合否は「元の札が打ち切られても切れない・値が残る」で決め、長さでは決めない"},
	// 期限は外より伸ばさない（DB 設計書 5.1。PR #41 の Claude のレビュー）。合否は、1 文の札の期限の値を外の期限とくらべて決める（時間は待たない）。
	{"internal/db/deadline_nest_test.go", "TestNestKeepGoingExecDoesNotExtend", "durpass", 3,
		"待ちではない。KeepGoing に渡す期限（30 分・0.3 秒）と、自分の期限を 1 時間にのばす長さ（db.WithCommitWindowForTests）。30 分のほうは、1 文の札の期限の値が外の 30 分をこえないか（のびる作りなら 1 時間になる）を見るだけ。0.3 秒のほうは、下の 1 秒の文が切られるか（失敗するか）を見る"},
	{"internal/db/deadline_nest_test.go", "TestNestKeepGoingExecDoesNotExtend", "sqlwait", 1,
		"DB で 1 秒眠る文は、0.3 秒の札で「失敗するはず」の文。正しい作りなら PC が遅くても 0.3 秒の期限で必ず切れるので、遅さで誤って落ちない（伸びる作りなら 15 秒の中で成功して見つかる）"},
	{"internal/db/deadline_nest_test.go", "TestNestKeepGoingRepeatedExecDoesNotExtend", "durpass", 2,
		"待ちではない。KeepGoing に渡す期限 30 分と、自分の期限を 1 時間にのばす長さ。2 回の文の札の期限の値が、どちらも外の期限をこえないかを見る"},
	{"internal/db/deadline_nest_test.go", "TestNestScanCommitAfterCommitDoNotExtend", "durpass", 8,
		"待ちではない。KeepGoing に渡す期限（30 分）・自分の期限を 1 時間にのばす長さ・AfterCommit の期限を縮める長さ 0.3 秒（db.WithCommitWindowForTests）。合否は、文の札の期限の値を外の期限とくらべるか、0.3 秒の札の中の 1 秒の文が失敗するかで決める"},
	{"internal/db/deadline_nest_test.go", "TestNestScanCommitAfterCommitDoNotExtend", "sqlwait", 1,
		"DB で 1 秒眠る文は、0.3 秒の AfterCommit の札で「失敗するはず」の文。正しい作りなら PC が遅くても必ず切れるので、遅さで誤って落ちない"},
	{"internal/db/deadline_nest_test.go", "TestNestPlainOuterDeadlineNotInherited", "timeout", 1,
		"待ちではない。印のないふつうの札に 30 分の期限を付け、ExecToEnd がそれを引き継がないかを見る。合否は、文の札の期限の値が外の 30 分より後（自分の 1 時間）かで決め、時間は待たない"},
	{"internal/db/deadline_nest_test.go", "TestNestPlainOuterDeadlineNotInherited", "durpass", 1,
		"待ちではない。自分の期限を 1 時間にのばす長さ（db.WithCommitWindowForTests）。外の 30 分より後になるかを値でくらべる"},
	{"internal/db/deadline_nest_test.go", "TestNestExpiredOuterDoesNotSend", "durpass", 1,
		"待ちではない。KeepGoing に 1 ミリ秒を渡し、期限が切れたのを Done で待ってから（見切りは testwait）、送らずにエラーになるかを見る"},
	{"internal/db/deadline_nest_test.go", "TestNestOuterLaterThanOwnWindowUsesOwn", "durpass", 2,
		"待ちではない。外の KeepGoing を 1 時間、自分の期限を 30 分（db.WithCommitWindowForTests）にして、文の札の期限の値が外より前（短いほう）かを見る"},
	{"internal/db/deadline_nest_test.go", "expiredKeep", "durpass", 1,
		"待ちではない。KeepGoing に 1 ミリ秒を渡し、期限が切れたのを Done で待つ（見切りは testwait）。切れた外の札を作るため。合否は長さでは決めない"},
	{"internal/db/deadline_nest_test.go", "TestNestExpiredOuterRollback", "durpass", 1,
		"待ちではない。まとまりを始める用の KeepGoing の期限 1 時間。期限の切れた札の Rollback の文の札の期限が、外の期限より後かを値でくらべる"},
	{"internal/db/deadline_nest_test.go", "TestNestExpiredOuterCommitToEnd", "durpass", 1,
		"待ちではない。まとまりを始める用の KeepGoing の期限 1 時間。期限の切れた札の CommitToEnd が ErrCommitWindow で終わり、行が残らないかを見る"},
	{"internal/db/deadline_nest_test.go", "TestNestShortLiveOuterRollback", "durpass", 2,
		"待ちではない。まとまりを始める用の KeepGoing 1 時間と、5 秒より短い外の KeepGoing 2 秒。Rollback の文の札の期限（今から 5 秒）が、外の 2 秒の期限より後かを値でくらべる（巻き戻しは外を作ったあとなので、遅い PC でも順番は変わらない）"},
	// L-71：呼び出しを通したテストでは、短い本物の期限を作らない（切れてほしい札は、作った時からもう切れている札にする。Q-494）。
	{"internal/httpapi/cancel_commit_harness_test.go", "cxSlowStep", "sleep", 1,
		"遅い PC のまね：全部の文を、送る前に 40 ミリ秒ずつ遅らせる（TestCancelD1WindowSlowMachine）。遅らせても遅らせなくても同じ結果になることを見るので、長さは合否に使わない。眠りは短くならないので、「短い本物の期限を呼び出し全体にかける作り」に戻ったときは必ず落ちる"},
	{"internal/httpapi/cancel_commit_more_test.go", "cxOrderGap", "sleep", 1,
		"時刻の前後を作る Sleep：20 ミリ秒眠ってから時刻を取り、「札の期限をのばす 1 文を始めた時刻」より確実にあとの時刻を作る。確定が終わったあとにも同じ眠りを置き、相手を調べる札を作る時刻を、確定を始めた時刻より確実にあとにする（Q-495）。" + reasonOrder},
	{"internal/httpapi/cancel_commit_more_test.go", "TestCancelAfterCommitDeadlineFromLatestStart", "add", 2,
		reasonDateValue + "。知らせる相手を調べる文の札の期限が「確定を始める前の時刻＋15 秒」以上・「確定を送る時の時刻＋15 秒」以下かを見る（値を前後の時刻ではさむので、遅い PC でも正しい作りは外れない。deadlineIsNowPlus と同じ形）"},
	{"internal/reqctx/reqctx_test.go", "keepGoing", "durpass", 1,
		"待ちではない。打ち切られない札（db.KeepGoing）を、見切り（testwait.GiveUp）と同じ長さで作る。合否は LogFailure・ClientGone の分かれ方で決め、長さでは決めない"},

	// --- realtime ---
	{"internal/realtime/hub_wait_test.go", "waitIdleMade", "sleep", 1, reasonPollGap + "（Wait が待ちの口を作るまで）"},

	// --- testwait ---
	{"internal/testwait/timing_rules_test.go", "TestTimingRulesCatches", "sqlwait", 2, "検査が SQL の中の時間を見つけるかを試す見本の文字（動かさない）"},
	{"internal/testwait/timing_rules_test.go", "(top)", "sqlwait", 1, "この検査が探す語（DB を眠らせる関数の名前など）を書いた正規表現そのもの。SQL ではない"},

	// --- workspace ---
	{"internal/workspace/dm_test.go", "TestDMGoneAndRejoin", "sleep", 1, reasonOrder},
	{"internal/workspace/dm_test.go", "TestDMListOrder", "add", 2, reasonDateValue + "。並び順を決める日時（基準＋ずらし）を作って DB に書く"},
	{"internal/workspace/dm_test.go", "dmw.rejoin", "sleep", 1, reasonOrder},
	{"internal/workspace/dm_test.go", "dmwWaitFor", "sleep", 1, reasonPollGap},
	{"internal/workspace/service_test.go", "TestCreateConcurrentSameKeyFirstRollsBack", "sleep", 1, reasonPollGap},
	{"internal/workspace/recent_edge_test.go", "TestCreateDuplicateEdge", "add", 2, reasonDateValue + "。「今」として渡す日時を、作った日時のちょうど 10 分あとと、その 100 万分の 1 秒あとにする（10 分の境目。U-08）"},

	// --- L-72（Q-552）：同じパッケージの製品の型・項目・関数へ渡す長さ（前は数えていなかった形）---
	// bench（負荷の道具）
	{"cmd/bench/main_test.go", "TestValidate_Accepts", "durpass", 3, reasonValueOnly + "。設定の値（遅れ・長さ）を入れて、確かめの関数が通すかを見る"},
	{"cmd/bench/main_test.go", "TestValidate_Rejects", "durpass", 2, reasonValueOnly + "。設定の値（負の遅れ・短すぎる長さ）を入れて、確かめの関数が断るかを見る"},
	{"cmd/bench/main_test.go", "good", "durpass", 2, reasonValueOnly + "。正しい設定の見本の値"},
	{"internal/bench/delayproxy_test.go", "newProxy", "durpass", 1, reasonValueOnly + "。片道の遅れの長さを中継へ渡す。中継は待ちを差し替えた wait（本物の時間で眠らない）に渡し、テストは受け取った長さを見る"},
	{"internal/bench/durations_test.go", "TestMillis", "durpass", 1, reasonValueOnly + "。ミリ秒の数に直す関数の入力"},
	{"internal/bench/s2count_test.go", "TestAddUntimed_BeforeWarmupNotCounted_AtBoundaryCounted", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	{"internal/bench/s2count_test.go", "TestAddUntimed_ByStatus", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	{"internal/bench/s2count_test.go", "TestAddUntimed_Concurrent", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	{"internal/bench/s2count_test.go", "TestAdd_ExpectedReplyDoesNotTouchUntimed", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	{"internal/bench/s2count_test.go", "TestCountS2Read_EveryReplyCountedExactlyOnce", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	{"internal/bench/s2count_test.go", "TestCountS2Read_SumsAcrossCalls", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	{"internal/bench/s2count_test.go", "TestCountS2Read_Table1", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	{"internal/bench/runwatch_test.go", "rwFx.measure", "durpass", 1, reasonValueOnly + "。回の記録の温まりの長さ（runWatch.Measure）。時計は偽の now で、長さは段の境目の時刻を作るだけ"},
	{"internal/bench/wavetabs_test.go", "TestWaveTabs_Ready_CtxCanceled", "durpass", 1, reasonGiveUpWindow + "。ready の上限（1 時間）を渡すが、ctx はもう切れているので、上限で終わる道には入らない"},
	{"internal/bench/wavetabs_test.go", "wtFinish", "durpass", 1, "finish の待ちの上限を渡す。呼び出しは wtLong（1 分。見切りと同じ役目で、上限の道に入らない長さ）か 0（上限の道を必ず通す）で、合否は待った長さでなく数で決める（前の s2tabs_test.go の s2Finish と同じ）"},
	{"internal/bench/wavetabs_test.go", "wtFx.deadlineOK", "add", 2, reasonDateValue + "。HTTP の ctx の期限が「テストの始まり＋20 秒」以上・「今＋20 秒」以下かを、時刻の前後だけでくらべる（待たない）"},
	{"internal/bench/wavetabs_test.go", "wtFx.sleep", "durpass", 2, "待ちではない。偽の眠り：渡された長さだけ偽の時計を進めて、すぐ返す（本物の時間は待たない）"},
	{"internal/bench/wavetabs_test.go", "wtReady", "durpass", 1, "ready の上限を渡す。時間は偽の時計（偽の眠りが進める）で計るので、本物の時間は待たない。短い上限はエラーになる道を作るため"},
	// --- L-88（待ちと答えの内訳。Q-592）のテスト ---
	{"internal/bench/wavesplit_test.go", "TestWaveSplit_CountsSameReadsAsRow", "add", 4, reasonDateValue + "。知らせ・打ち始め・返事の時刻を足し算で作り、待ちと答えに分けた数をくらべるだけ（待たない）"},
	{"internal/bench/wavesplit_test.go", "TestWaveSplit_StoppedAndRestartedAreNotCounted", "add", 7, reasonDateValue + "。知らせ・打ち始め・返事の時刻を足し算で作り、待ちと答えに分けた数をくらべるだけ（待たない）"},
	{"internal/bench/wavesplit_test.go", "TestWaveSplit_TextSkipsEmptyRows", "add", 3, reasonDateValue + "。知らせ・打ち始め・返事の時刻を足し算で作り、待ちと答えに分けた数をくらべるだけ（待たない）"},
	{"internal/bench/wavesplit_test.go", "newSplitTabs", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（newWaveRows）"},
	// --- Q-574・Q-575（L-70 のレビューの直し）のテスト ---
	{"internal/bench/tally_test.go", "TestTally_AddSince_V10_AddIsAddSinceWithPlannedTwice", "durpass", 2, reasonValueOnly + "。集計の温まりの長さ（NewTally）と、AddSince へ渡す時刻（ゼロ時点からの ns）の作り方。待たない"},
	{"internal/bench/tally_test.go", "TestTally_AddSince_V10_FailureAndOthersFollowWindow", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	{"internal/bench/tally_test.go", "TestTally_AddSince_V10_WindowDecidesWarmupOriginDecidesLatency", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	{"internal/bench/spreadtab_test.go", "TestSpreadJitterMin", "durpass", 1, "待ちではない。偽の眠りが、渡された長さをミリ秒の数にして覚え、すぐ返す（本物の時間は待たない）。合否は、その数が乱数どおりかで決める"},
	{"internal/bench/spreadtab_test.go", "TestWaveTabs_SpreadReachesEveryPart", "durpass", 1, "待ちではない。偽の時計（wtFx.nowNs）を 40 ミリ秒進めるだけ。眠りは、テストが 1 つずつ起こす"},
	{"internal/bench/waverun_test.go", "TestS8RoundsIn_CountsRoundsInsideDuration", "durpass", 3, reasonValueOnly + "。-duration の中に入る回の数を数えるだけの関数（s8RoundsIn）へ長さを渡す。渡った先で眠らない"},
	{"internal/bench/waverun_test.go", "TestWaveRun_S8_RoundsAndHello", "durpass", 1, reasonValueOnly + "。回の数を数えるだけの関数（s8RoundsIn）へ -duration を渡す"},
	{"internal/bench/waverun_test.go", "wrRunCtx", "durpass", 1,
		"本物の時間を使う runWavePlan（V17）へ -duration（2 秒など）を渡す。runWavePlan は準備の落ち着き待ち（1.5 秒の決まり）などで本物の時間を使うため、時計は差しかえない。合否は数・順番・名前で決め、かかった長さでは決めない（Z5）"},
	{"internal/bench/waverun_test.go", "wrTiming", "durpass", 6,
		"本物の時間を使う runWavePlan へ渡す小さい waveTiming（温まり 0.3 秒・落ち着き 0.3 秒・片づけ 1 秒・準備の上限・S8 の間隔 0.6 秒・開始の遅れ 0.1 秒）。小さくして速く終わらせるだけで、合否は数・順番・名前で決める（Z5）"},
	{"internal/bench/waverun_test.go", "TestWaveRun_V10_OriginIsPreviousOperationDone", "sleep", 1,
		"偽の HTTP の遅れ：2 回目の回の「入る」の返事だけを 0.4 秒遅らせ、「出る」の速さがその遅れを含まないこと（速さの起点は前の操作が終わった時刻＝V10）を見る。眠りは短くならないので、遅い PC でも「入る」は 0.3 秒以上かかる。出るの上限（0.3 秒）は、遅れ（0.4 秒）を含めたら必ず超える線で、正しい作りの出る（数ミリ秒）の 50 倍以上の余り（Q-268 の ①②）"},
	{"internal/bench/waverun_test.go", "wrServer.dial", "afterfunc", 1,
		"偽のサーバーが hello を、Dial が返ったあとに届けるための短い遅れ（本物の WS も、つないだあとにサーバーが送る）。待ちではなく、合否に使わない。遅くなっても hello は必ず届く（準備の落ち着き待ちは hello を待つ）"},
	{"internal/bench/schedule_test.go", "TestSchedule_Deterministic", "durpass", 2, reasonValueOnly + "。送る時刻の表を作る間隔（Schedule）"},
	{"internal/bench/schedule_test.go", "TestSchedule_NonPositiveInterval_NoPanicAndEmpty", "durpass", 1, reasonValueOnly + "。送る時刻の表を作る間隔（Schedule）"},
	{"internal/bench/schedule_test.go", "TestSchedule_NonPositiveN_IsEmpty", "durpass", 1, reasonValueOnly + "。送る時刻の表を作る間隔（Schedule）"},
	{"internal/bench/schedule_test.go", "TestSchedule_Values", "durpass", 1, reasonValueOnly + "。送る時刻の表を作る間隔（Schedule）"},
	{"internal/bench/tally_test.go", "TestTally_ConcurrentAdd", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	{"internal/bench/tally_test.go", "TestTally_ConcurrentAddAndSummary", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	{"internal/bench/tally_test.go", "TestTally_Failed", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	{"internal/bench/tally_test.go", "TestTally_LatencyIsDoneMinusPlanned", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	{"internal/bench/tally_test.go", "TestTally_MultipleExpected", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	{"internal/bench/tally_test.go", "TestTally_NoExpected_AllOthers", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	{"internal/bench/tally_test.go", "TestTally_StatusZeroWithErr_IsFailedEvenIfLatencySmall", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	{"internal/bench/tally_test.go", "TestTally_Summary_Duplicates", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	{"internal/bench/tally_test.go", "TestTally_Summary_Empty", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	{"internal/bench/tally_test.go", "TestTally_Summary_One", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	{"internal/bench/tally_test.go", "TestTally_Summary_PercentileRank_AllN", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	{"internal/bench/tally_test.go", "TestTally_Summary_PercentileRank_Examples", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	{"internal/bench/tally_test.go", "TestTally_Summary_Repeatable_AndContinues", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	{"internal/bench/tally_test.go", "TestTally_UnexpectedStatus_CountedNotTimed", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	{"internal/bench/tally_test.go", "TestTally_Warmup_Boundary", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	{"internal/bench/tally_test.go", "TestTally_Warmup_NotInAnyCount", "durpass", 1, reasonValueOnly + "。集計の温まりの長さ（NewTally）"},
	// auth
	{"internal/auth/cancel_stages_test.go", "TestLoginHoldLimitAndCancelTogether", "durpass", 1, "turnHold を 1 ナノ秒にし、待ち始める前に上限がもう過ぎている形を作る（本物の時間を待たない。上限の中で成功しないといけない動きはない）"},
	{"internal/auth/failures_review_test.go", "TestClearTwice", "durpass", 2, reasonValueOnly + "。記録の期限（Redis に入れる長さ）の 1 時間と、台本へミリ秒で渡す済みの印の期限（札の期限の 2 倍。newTestService が見切りよりずっと長くする）。どちらもテストの間に切れない"},
	{"internal/auth/failures_review_test.go", "TestLateAcquireAfterReleaseDoesNotLeaveTurn", "durpass", 2, reasonValueOnly + "。記録の期限（Redis に入れる長さ）の 1 時間と、札を取る台本へミリ秒で渡す札の期限（newTestService が見切りよりずっと長くする）。台本は札を返したあとに 1 回呼ぶだけで、期限の中で成功しないといけない動きはない"},
	{"internal/auth/failures_review_test.go", "TestLoginGivesUpAfterHoldLimit", "durpass", 1, "turnHold を 150 ミリ秒に縮める。その枠の中は計算の順番を待つだけ（順番は全部ふさいである）で、成功しないといけない動きはない。上限に当たってあきらめるのが合否（帰るまでの長さは測らない。Q-686）"},
	{"internal/auth/failures_review_test.go", "TestRecordFailureTwice", "durpass", 6, reasonValueOnly + "。記録の期限（Redis に入れる長さ）の 1 時間と、台本へミリ秒で渡す同じ 1 時間・済みの印の期限（札の期限の 2 倍。newTestService が見切りよりずっと長くする）。どれもテストの間に切れない"},
	{"internal/auth/failures_review_test.go", "TestAcquireTwiceWithSameToken", "durpass", 1, reasonValueOnly + "。札を取る台本へミリ秒で渡す札の期限（newTestService が見切りよりずっと長くする）。札を取った直後に 1 回呼ぶだけで、期限の中で成功しないといけない動きはない"},
	{"internal/invite/lock_boundary_test.go", "lkmJoinAtExpiry", "durpass", 1, reasonDateValue + "。招待の期限を、待っている参加のまとまりの始めの時刻から 0・±1 マイクロ秒ずらした日時にする（マイクロ秒の数にして SQL へ渡す）"},
	{"internal/auth/failures_review_test.go", "TestRecordTimesAreRoundedUp", "durpass", 1, reasonValueOnly + "。記録の期限（Redis に入れる長さ）の 1 時間。テストの間に切れない"},
	{"internal/auth/failures_scene_test.go", "TestTurnA7FullWarnLimited", "durpass", 2, "知らせの間（warnFull.every）を 50 ミリ秒に縮める・1 時間に戻す。間を過ぎたかは、60 ミリ秒の眠り（sleep の行）で必ず過ぎる側に作る。短い時間の中で成功しないといけない動きはない"},
	{"internal/auth/failures_scene_test.go", "makeTurnsLong", "durpass", 3, reasonGiveUpWindow + "（longWait は見切りの 10 倍。turnWait・turnHold がその長さ、turnTTL がその 2 倍。Q-686）"},
	{"internal/auth/failures_scene_test.go", "TestTurnBWaitTimeout", "durpass", 1, "turnWait を 200 ミリ秒に縮める。待つ間に Redis の頼み（札を取る台本）が遅れても、結果は同じ「今はログインできません」（期限は頼みの返事のあとで見る）。短い時間の中で成功しないといけない動きはない（L-72 で読んで確かめた）"},
	{"internal/auth/failures_scene_test.go", "TestTurnDStaleTurnCannotWrite", "durpass", 1, reasonValueOnly + "。記録の期限（Redis に入れる長さ）の 1 時間。テストの間に切れない"},
	{"internal/auth/failures_scene_test.go", "TestTurnDefaultDurations", "durpass", 2, "待ちではない。返し直しの間（長さの並び）を slices.Equal で、決まりの値と比べるだけ"},
	{"internal/auth/failures_scene_test.go", "setRetryDelays", "durpass", 2, "返し直しの間（製品のパッケージの変数 turnReleaseRetryDelays）を、テストの間だけ変えて戻す。呼び出しは、見切り（testwait.GiveUp）・その 10 倍の longWait・空（返し直さない）だけで、短い本物の時間の中で成功しないといけない動きはない（L-72 のレビューで呼び出しを全部確かめた）"},
	{"internal/auth/service_test.go", "TestRunCleanupLoop", "durpass", 2, "待ちではない。差し替えた wait が受け取った長さの並びを、slices.Equal で決まりの値と比べるだけ"},
	{"internal/auth/service_test.go", "TestSleepCtx", "durpass", 1,
		"テストの対象そのもの（製品の svc.sleep を変数に入れて呼ぶ）に長さを渡す。20 ミリ秒は下限だけを見る長さ、1 時間は止める合図で終わることを見る長さで、どちらも上限で合否を決めない（L-72 の再レビューで、関数を入れた変数を呼ぶ形も数えるようにして当たった）"},
	{"internal/auth/service_test.go", "TestRunLoop", "durpass", 2, "runLoop へ間隔の値を渡す。待ちは差し替えた wait（本物の時間で眠らない）が受け取り、テストは受け取った長さを見る"},
	{"internal/auth/service_test.go", "TestRunLoopStopsWhenWorkIsCancelled", "durpass", 2, "runLoop へ間隔の値を渡す。待ちは差し替えた wait（本物の時間で眠らない）が受け取る"},
	// httpapi
	{"internal/httpapi/realtime_test.go", "TestWSExpiredSessionIsClosedByPeriodicCheck", "durpass", 1, reasonSooner + "（札の確かめを 50 ミリ秒ごとに）"},
	{"internal/httpapi/realtime_test.go", "TestWSPingIsRepeated", "durpass", 1, reasonSooner + "（ping を 50 ミリ秒ごとに）"},
	{"internal/httpapi/ws_client_message_test.go", "TestWSClientMessageAlwaysClosesWith1008", "durpass", 5, reasonSooner + "（ping と札の確かめを 1 ミリ秒ごとに回し、画面から届く瞬間と重ねる。合否は閉じる番号だけで決める）"},
	{"internal/httpapi/ws_close_matrix_test.go", "TestWSCloseEdge", "durpass", 4, reasonSooner + "（ping を 20 ミリ秒ごとに。返事を待っている状態を作る。残りの 1 件は、返事を待つ長さを見切りの 10 倍にするもので、待ち切る作りを見切りで落とす。Q-686）"},
	{"internal/httpapi/ws_close_matrix_test.go", "TestWSCloseMatrix", "durpass", 2, reasonSooner + "（ping と札の確かめを 20 ミリ秒ごとに。そのマスの状態を作る）"},
	{"internal/httpapi/ws_close_matrix_test.go", "TestWSCloseMix", "durpass", 2, reasonSooner + "（ping と札の確かめを 20・30 ミリ秒ごとに回し、出来事と重ねる。合否は、終わるか・番号の数だけで決める）"},
	{"internal/httpapi/ws_close_matrix_test.go", "wcPingStuck", "durpass", 1, reasonSooner + "（ping を 20 ミリ秒ごとに）"},
	{"internal/httpapi/ws_close_matrix_test.go", "TestWSCloseOneAtATime", "durpass", 1, reasonSooner + "（ping を 20 ミリ秒ごとに）"},
	{"internal/httpapi/ws_close_matrix_test.go", "TestWSCloseOneAtATime", "sleep", 3,
		"B28 の 100 ミリ秒は、まちがった作りが知らせを取り出すのを待つ間（短すぎても、正しい作りは落ちない）。B29 の 2.2 秒 2 つは Q-268 の下限：受け取りが止まっている長さそのもの。順番を待つ時間も数えるまちがった作りは、合わせて 4.4 秒で 4 秒の期限（wsWriteTimeout）をこえて切れる。正しい作りは 1 つずつ数えるので、1.8 秒の余り"},
	{"internal/httpapi/ws_close_matrix_test.go", "TestWSCloseSkipsCheck", "durpass", 1, reasonSooner + "（札の確かめを 20 ミリ秒ごとに）"},
	{"internal/httpapi/ws_close_matrix_test.go", "TestWSCloseSkipsCheck", "sleep", 1, reasonOrder + "。確かめの時刻（20 ミリ秒ごと）が、書いている間に必ず来るようにする"},
	{"internal/httpapi/ws_close_matrix_test.go", "wcLine.waitFor", "sleep", 1, reasonPollGap},
	{"internal/httpapi/search_refresh_test.go", "TestSearchRefreshR09CanceledCaller", "durpass", 1, reasonGiveUpWindow},
	{"internal/httpapi/search_refresh_test.go", "TestSearchRefreshR09Timeout", "durpass", 1, reasonGiveUpWindow + "（打ち切りの設定が長ければ通る、の側）"},
	{"internal/httpapi/search_refresh_test.go", "TestSearchRefreshR09WholeTimeout", "durpass", 1, reasonGiveUpWindow + "（本物の枠のまま、3 つの段の枠の終わりが同じかを見る）"},
	{"internal/httpapi/search_test.go", "TestSearchExpireNeedsTestWindow", "durpass", 1, reasonGiveUpWindow + "（試しの枠を付け忘れた形を、わざと作る）"},
	{"internal/httpapi/search_test.go", "TestSearchS49Timeout", "durpass", 1, reasonGiveUpWindow + "（打ち切りの設定が長ければ通る、の側）"},
	{"internal/httpapi/search_test.go", "TestSearchS49WholeTimeout", "durpass", 1, reasonGiveUpWindow + "（本物の枠のまま、3 つの段の枠の終わりが同じかを見る）"},
	{"internal/httpapi/search_test.go", "srchWindowOpts", "durpass", 1, reasonGiveUpWindow},
	{"internal/httpapi/search_test.go", "srchSlowStep", "sleep", 1, "遅い PC のまねの 1 文ぶんの遅れ（L-71 の cxSlowStep と同じ形）。長さは合否に使わず、枠の中の文を遅らせても同じ結果になることを見る（眠りは短くならないので、遅い PC でさらに遅くなっても結果は同じ）"},
	{"internal/httpapi/search_test.go", "srchSlowWindow", "durpass", 1, "口が受け取った長さを、そのまま試しの枠へ渡す（製品の context.WithTimeout と同じ長さにするため。テストは見切りの長さを渡す）"},
	{"internal/httpapi/search_test.go", "testSearchS49CanceledCallerAt", "durpass", 1, reasonGiveUpWindow},
	// message
	{"internal/message/attachment_scene_test.go", "TestAttachSendCleanupRace", "durpass", 1, reasonValueOnly + "。送らなかった添付の古さの境目（24 時間）"},
	{"internal/message/cleanup_drain_test.go", "atcEnv.drainUnsent", "durpass", 1, reasonValueOnly + "。送らなかった添付の古さの境目（UnsentLifetime）"},
	{"internal/message/cleanup_lease_test.go", "TestCleanupLoopRunsAtStart", "durpass", 2, "片づけのループの刻みを 24 時間にして、刻みでは動かない形にする（起動してすぐの 1 回だけを見る）。待ちではない"},
	{"internal/message/cleanup_stuck_boundary_test.go", "TestStuckBoundaryBatch", "durpass", 1, reasonValueOnly + "。上げかけの添付の古さの境目（StuckUploadLifetime）"},
	{"internal/message/cleanup_stuck_boundary_test.go", "TestStuckBoundaryOneHour", "durpass", 1, reasonValueOnly + "。上げかけの添付の古さの境目（StuckUploadLifetime）"},
	{"internal/message/cleanup_stuck_boundary_test.go", "TestStuckBoundaryReadyRowsStay", "durpass", 1, reasonValueOnly + "。上げかけの添付の古さの境目（StuckUploadLifetime）"},
	{"internal/message/cleanup_stuck_boundary_test.go", "atcEnv.drainStuck", "durpass", 1, reasonValueOnly + "。上げかけの添付の古さの境目（StuckUploadLifetime）"},
	{"internal/message/cleanup_stuck_test.go", "TestStuckUploadCleanupBeforeReady", "durpass", 1, reasonValueOnly + "。上げかけの添付の古さの境目（StuckUploadLifetime）"},
	{"internal/message/cleanup_stuck_test.go", "TestStuckUploadLockedRowSkipped", "durpass", 2, reasonValueOnly + "。上げかけの添付の古さの境目（StuckUploadLifetime）"},
	{"internal/message/cleanup_stuck_test.go", "TestStuckUploadOldIsDeleted", "durpass", 1, reasonValueOnly + "。上げかけの添付の古さの境目（StuckUploadLifetime）"},
	{"internal/message/cleanup_stuck_test.go", "TestStuckUploadOverBatchAllDeleted", "durpass", 1, reasonValueOnly + "。上げかけの添付の古さの境目（StuckUploadLifetime）"},
	{"internal/message/cleanup_stuck_test.go", "TestStuckUploadReadyUnsentStays", "durpass", 1, reasonValueOnly + "。上げかけの添付の古さの境目（StuckUploadLifetime）"},
	{"internal/message/cleanup_stuck_test.go", "TestStuckUploadYoungStays", "durpass", 1, reasonValueOnly + "。上げかけの添付の古さの境目（StuckUploadLifetime）"},
	{"internal/message/conv_shape_test.go", "TestConvShapeZ5", "durpass", 3, reasonGiveUpWindow},
	{"internal/message/details_scene_test.go", "TestDetailsAspects", "durpass", 3, "待ちではない。C5 は、送る前の添付の片づけに渡す「90 年より古いもの」の境目（自分の 20 件だけを 100 年前にする）。C9 の 2 つは、始まる前に必ず切れている枠（1 ナノ秒）で、時間切れの断りを見る（遅い PC でも結果は同じ）"},
	{"internal/message/details_scene_test.go", "dsAgain", "durpass", 1, reasonGiveUpWindow},
	{"internal/message/details_scene_test.go", "dsFind", "durpass", 1, reasonGiveUpWindow},
	{"internal/message/search_deadline_q288_test.go", "TestSearchWindowExpiredAndCallerGoneQ288", "durpass", 2, reasonGiveUpWindow},
	{"internal/message/search_window_test.go", "TestSearchWindowMakerOncePerCall", "durpass", 2, "in.Timeout がそのまま枠の作り方の口に渡るかを見る値（30 秒。見切りと違う長さにして見分ける）。試しの枠の中の本物の枠で、テストの間に切れない。合否は渡った長さが同じかで決める"},
	{"internal/message/search_window_test.go", "TestSearchWindowWithoutMakerIsReal", "durpass", 1, reasonGiveUpWindow + "（口がないときに本物の枠になるかを見る）"},
	{"internal/message/search_window_test.go", "windowSpy.window", "durpass", 1, "口が受け取った長さを、そのまま試しの枠へ渡す（製品の context.WithTimeout と同じ長さにするため）"},
	{"internal/message/upload_cancel_test.go", "TestUploadCancelCleanup", "durpass", 1, reasonValueOnly + "。送らなかった添付の古さの境目（UnsentLifetime）"},
	// testwait
	{"internal/testwait/testwait.go", "NewWindow", "timeout", 1, "試しの枠の中の本物の枠（製品の context.WithTimeout と同じ長さ・期限を見せる）。長さは呼び出し側が決める（検索のテストは見切りか、テストの間に切れない長さ）。打ち切りの場面は Expire で作る（Q-550）"},
	{"internal/testwait/window_test.go", "openWindow", "durpass", 1, reasonGiveUpWindow + "（試しの枠の決まりのテスト）"},
	{"internal/testwait/window_test.go", "TestWindowExpireRaces", "durpass", 1, reasonJitter + "。1 ナノ秒の枠で、本物の時間切れと Expire をわざと競争させる"},
}
