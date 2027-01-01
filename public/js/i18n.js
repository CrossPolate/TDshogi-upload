/**
 * i18n.js — 多语言（PLAN §Z5）
 *
 * 设计取舍（三条，都是为了让"加一种语言"的边际成本尽量低）：
 *
 * 1. **以中文原文当键**。本项目只有一种源语言，所谓"key"本来就是那句待翻译的话——
 *    再立一层 `t.home.hero.title` 式的 key 命名空间，等于每加一句文案都要同时改
 *    HTML/JS + 词典 + key 表三处。代价是**改中文原文会丢翻译**，
 *    所以靠一条测试兜底：「en 词典的值里不许残留中文」+「键必须非空」。
 *
 * 2. **DOM 整段匹配**：文本节点的 `trim()` 后**完全等于**某个词条时才替换，
 *    属性（`placeholder`/`title`/`aria-label`）同理。于是**静态页面零改动**就会被覆盖——
 *    不需要给每个元素标 `data-i18n`。刻意只做"整段相等"，避免把长句里的词误替换成英文
 *    （那种"半句中文半句英文"的界面比不翻译更难读）。
 *
 * 3. **节点记住原文**（WeakMap）。否则切到英文后，节点里存的就是英文，
 *    再切回中文时拿英文去查表必然查不到 —— 用户就"回不去中文"了。
 *
 * ⚠️ 中文是默认语言，此文件对中文用户**零开销**：不建观察器、DOM 扫描直接跳过。
 * ⚠️ 服务端下发的字符串（错误提示、系统播报）也走 `t()`（`UI.toast` 是必经之路），
 *    所以**给词典补一条就能翻一条**，不必改服务端；带变量的句子（`已批准 3 人`）
 *    需要在调用点用 `t('已批准 {n} 人', { n })`。
 */
(function () {
  const STORAGE_KEY = 'tdshogi_locale';

  /**
   * 可选语言。`short` 用于导航栏那个小按钮（点一下轮换到下一种）。
   *
   * ⚠️ 顺序 = 轮换顺序。中文放第一（默认语言、也是词典的"源语言"）。
   * 日语排在英文之后：将棋术语本就来自日语，而且中文界面里大量术语**已经就是日文汉字**
   * （先手/後手/詰み/香落ち/二枚落ち…），所以 ja 词条里有一批与原文**完全相同**是**正常**的
   * ——英语那套"译文不许与原文相同"的约束对 ja 不适用（ja 另有一套人工自检，见下方 ja 词表注释）。
   */
  const LOCALES = [
    { id: 'zh-CN', label: '中文', short: '中' },
    { id: 'en', label: 'English', short: 'EN' },
    { id: 'ja', label: '日本語', short: 'JA' },
  ];

  // ==================================================================
  // 词典：`en` 下是「中文原文 → 英文」。变量写成 `{name}`。
  // ==================================================================
  const DICT = {
    en: {
      // ---- 导航与通用 ----
      首页: 'Home',
      对战: 'Play',
      棋谱: 'Games',
      赛事: 'Tournaments',
      竞技场: 'Arena',
      个人: 'Profile',
      管理后台: 'Admin console',
      切换主题: 'Toggle theme',
      设置: 'Settings',
      语言: 'Language',
      菜单: 'Menu',
      通知: 'Notifications',
      通知中心: 'Notification center',
      全部已读: 'Mark all read',
      没有未读通知: 'No unread notifications',
      暂时没有通知: 'No notifications yet',
      登录账号后查看通知: 'Sign in to view notifications',
      '好友与约战': 'Friends & challenges',
      '登录后可使用好友、关注和约战。': 'Sign in to use friends, follows and challenges.',
      '加好友': 'Add friend',
      '关注': 'Follow',
      '拉黑': 'Block',
      '好友': 'Friends',
      '约战': 'Challenges',
      '关注 / 粉丝': 'Following / followers',
      '已拉黑': 'Blocked',
      '账号 ID 或用户名': 'Account ID or username',
      '暂无好友': 'No friends yet',
      '异步长局': 'Correspondence',
      '每步 1/3/7 天，适合跨时区与忙时对局。': '1/3/7 days per move, for cross-timezone play.',
      '对手账号 ID 或用户名': 'Opponent account ID or username',
      '邀请对局': 'Invite to a game',
      '执先': 'Play first',
      '执后': 'Play second',
      '返回列表': 'Back to list',
      '中止对局': 'Abort game',
      '同意和棋': 'Accept draw',
      '拒绝和棋': 'Decline draw',
      '提和': 'Offer draw',
      '暂无长局。输入对手账号发起一局。': 'No correspondence games yet. Enter an opponent to start one.',
      '研究收藏': 'Study collections',
      '开局统计': 'Opening stats',
      '新建研究': 'New study',
      '研究标题': 'Study title',
      '私密': 'Private',
      '公开': 'Public',
      '打开': 'Open',
      '收藏棋谱': 'Add game',
      '棋谱 ID': 'Game ID',
      '还没有研究。': 'No studies yet.',
      '还没有收藏棋谱。': 'No saved games yet.',
      '暂无公开棋谱数据。': 'No public game data yet.',
      '创建竞技场': 'Create arena',
      '名称': 'Name',
      '{n} 分钟': '{n} min',
      '每 {n} 分钟配对': 'Pair every {n} min',
      '{n} 人': '{n} players',
      '第 {n} 轮': 'Round {n}',
      '下一轮': 'Next round',
      '我主办': 'Hosted by me',
      '10秒快棋': '10 s bullet',
      '配对间隔': 'Pairing interval',
      '对局时制': 'Time control',
      '积分榜': 'Standings',
      '最近轮次': 'Recent rounds',
      '全部竞技场': 'All arenas',
      '详情': 'Details',
      '退出': 'Leave',
      '题库': 'Puzzles',
      '每日诘将棋': 'Daily puzzles',
      '查看': 'View',
      '已读': 'Read',
      '收藏到研究': 'Save to study',
      '选择研究': 'Choose a study',
      '备注（可选）': 'Note (optional)',
      '收藏': 'Save',
      '棋谱广场': 'Game gallery',
      '共 {n} 局': '{n} games',
      '开局 / 战法：': 'Opening',
      '清除': 'Clear',
      '个人 · 游客': 'Profile · Guest',
      '个人 · 已登录账号': 'Profile · Signed in',
      复制: 'Copy',
      已复制: 'Copied',
      确定: 'OK',
      取消: 'Cancel',
      关闭: 'Close',
      返回: 'Back',
      保存: 'Save',
      刷新: 'Refresh',
      加载中: 'Loading…',
      暂无: 'None',
      暂无数据: 'No data yet',
      没有数据: 'No data',
      查看详情: 'View details',
      在线: 'Online',
      离线: 'Offline',
      未知: 'Unknown',
      无名棋士: 'Unnamed player',
      系统: 'System',
      你: 'You',

      // ---- 时间控制（服务端下发的 name 也照此翻） ----
      '10 分钟包干（标准比赛）': '10 min sudden death (standard)',
      '15 分钟 + 60 秒读秒': '15 min + 60 s byoyomi',
      '10 分钟 + 30 秒读秒': '10 min + 30 s byoyomi',
      '10 秒快棋': '10 s bullet',
      '10分钟包干': '10 min',
      '15分+60秒': '15 min + 60 s',
      '10分+30秒': '10 min + 30 s',
      '10秒': '10 s',

      // ---- 首页 ----
      天锻将棋道场: 'TDShogi Dojo',
      开始对局: 'Play now',
      随机观战: 'Watch a game',
      个人主页: 'Profile',
      练习棋盘: 'Practice',
      '同屏对弈，随时悔棋': 'Play on one screen with takebacks',
      '同屏双人 · 标准将棋 · 不记战绩': 'Two players · Standard shogi · Unrated',
      后手: 'White',
      悔棋: 'Undo',
      重新开始: 'Restart',
      翻转棋盘: 'Flip board',
      着法记录: 'Moves',
      总榜: 'Overall',
      标准: 'Standard',
      极速: 'Ultra',
      排行榜时制: 'Leaderboard by time control',
      '正在加载排行榜…': 'Loading rankings…',
      '排行榜加载失败，请稍后重试': 'Could not load the rankings. Please try again.',
      '首页数据加载失败，请稍后重试': 'Could not refresh the dashboard. Please try again.',
      暂无公告: 'No announcements yet',
      暂无对局记录: 'No games yet',
      '还没有完成的对局 —— 第一局就等你来下！': 'No completed games yet. Play the first one!',
      '10 分钟包干（标准）': '10 min sudden death',
      '平手：双方对等开局；选择让子则由上手（先手）少若干枚棋子。': 'Even game: both sides start equal. With a handicap, the stronger side starts with fewer pieces.',
      '（不计 ELO · 设了密码才需密码加入）': '(Unrated · Password only if set)',
      '查看赛程、报名与对阵': 'Schedule, sign-ups and pairings',
      '浏览公开棋谱，逐手复盘': 'Replay public games move by move',
      '管理账号、战绩与装扮': 'Account, results and appearance',
      '匹配在线对手，或用房间码与好友对局。': 'Find an opponent or play a friend with a room code.',
      '日本将棋 · 在线实时对战 · 免注册即刻对局': 'Japanese shogi · real-time online play · no sign-up required',
      '⚔️ 开始对局': '⚔️ Start a game',
      '🎲 随机观战': '🎲 Watch a random game',
      在线人数: 'Online',
      对局中: 'Playing',
      等待对局: 'Waiting',
      复盘中: 'Reviewing',
      累计棋谱: 'Games played',
      三步开始你的将棋之旅: 'Three steps to start playing shogi',
      立即开局: 'Play right away',
      '无需注册，打开就能玩。快速匹配在线对手，或生成房间码邀请好友来一局。':
        'No sign-up needed — just start. Match with an online player, or create a room code and invite a friend.',
      登记账号: 'Create an account',
      '注册正式账号，ELO 评级、胜绩与全部棋谱永久保存，游客数据可一键升级迁移。':
        'Register to keep your ELO rating, results and all game records — your guest data migrates in one click.',
      复盘精进: 'Review and improve',
      '每局自动存为标准 KIF/CSA 棋谱，复盘器支持书签、评论与变着研究。':
        'Every game is saved as standard KIF/CSA. The reviewer supports bookmarks, comments and variations.',
      系统公告: 'Announcements',
      ELO排行榜: 'ELO leaderboard',
      最新对局战报: 'Latest results',
      '查看我的棋谱 →': 'My games →',
      将棋规则速查: 'Shogi rules at a glance',
      '目标：将死对方的王（玉将）': 'Goal: checkmate the opponent’s king',
      '轮流走子，攻击对方的王使其无路可逃即为「詰み」（将死）获胜。被将军时必须应将；本平台服务端自动判定王手与将死。':
        'Players alternate moves; trapping the opponent’s king with no escape is checkmate (詰み) and wins. You must answer a check — the server detects checks and mate for you.',
      '升变：进入敌阵可强化棋子': 'Promotion: upgrade a piece in the enemy camp',
      '棋子进入、离开或在对方三段阵地内移动时可以选择升变（翻面）：飞车→龙王、角行→龙马、银将/桂马/香车/步兵均获得金将走法。玉与金不能升变。':
        'A piece may promote (flip) when it moves into, out of, or within the enemy’s last three ranks: rook→dragon, bishop→horse, and silver/knight/lance/pawn all gain gold-general moves. King and gold cannot promote.',
      '打入：吃掉的棋子归你使用': 'Drops: captured pieces join your hand',
      '吃掉的对方棋子放入自己的驹台，之后可在任意空格「打入」重新上战场——这是将棋最独特的规则（二步、打步詰等禁手已由服务端校验）。':
        'Captured pieces go to your hand and can later be dropped onto any empty square — shogi’s most distinctive rule. Illegal drops (two pawns on a file, pawn-drop mate, etc.) are rejected by the server.',

      // ---- 大厅 ----
      快速匹配: 'Quick match',
      '点击后自动与在线棋手配对，无需房间码': 'Automatically paired with an online player — no room code needed',
      '寻找对手中…': 'Looking for an opponent…',
      取消匹配: 'Cancel match',
      创建房间: 'Create a room',
      '生成 6 位房间码，邀请好友加入对局。': 'Get a 6-character room code and invite a friend.',
      比赛时间: 'Time control',
      '手合割（让子）': 'Handicap',
      '不让子：双方各 20 枚，房主随机执先手，计入 ELO。':
        'No handicap: 20 pieces each, the host plays a random colour, rated.',
      '🔒 私人房间': '🔒 Private room',
      '（不计 ELO，经验照常 · 不开放观战）': '(unrated, XP still earned, no spectators)',
      '房间密码（4-8 位，可留空表示不设密码）': 'Room password (4–8 chars, leave empty for none)',
      加入房间: 'Join a room',
      '输入 6 位房间码': 'Enter the 6-character room code',
      房间码: 'Room code',
      房间号: 'Room code',
      加入: 'Join',
      观战: 'Watch',
      '👁 观战（用房间码）': '👁 Watch (with a room code)',
      '进行中的对局': 'Games in progress',
      '当前没有进行中的对局': 'No games in progress',
      '人观战': 'watching',
      房间对局: 'Room game',
      快速对局: 'Quick match game',

      // ---- 让子（手合割） ----
      平手: 'Even game',
      香落ち: 'Lance handicap',
      右香落ち: 'Right-lance handicap',
      角落ち: 'Bishop handicap',
      飛車落ち: 'Rook handicap',
      飛香落ち: 'Rook + lance handicap',
      二枚落ち: 'Two-piece handicap',
      四枚落ち: 'Four-piece handicap',
      六枚落ち: 'Six-piece handicap',
      八枚落ち: 'Eight-piece handicap',
      十枚落ち: 'Ten-piece handicap',
      让子: 'Handicap',
      上手: 'Giver (handicap)',
      下手: 'Receiver (handicap)',

      // ---- 对局页 ----
      房间: 'Room',
      对局: 'Game',
      认输: 'Resign',
      再来一局: 'Rematch',
      请求再来一局: 'Request a rematch',
      退出对局: 'Leave game',
      对手断线: 'Opponent disconnected',
      对手已断线: 'Opponent is disconnected',
      '⚠️ 断线': '⚠️ Disconnected',
      '连接中…': 'Connecting…',
      '对手': 'Opponent',
      你已获胜: 'You win',
      你已落败: 'You lose',
      和棋: 'Draw',
      未完成: 'Unfinished',
      胜利: 'Win',
      失败: 'Loss',
      胜: 'Win',
      负: 'Loss',
      持驹: 'In hand',
      观众: 'Spectators',
      暂无观众: 'No spectators yet',
      操作: 'Actions',
      聊天: 'Chat',
      全部: 'All',
      发送: 'Send',
      说点什么: 'Say something…',
      系统消息: 'System',
      走子记录: 'Move list',
      入玉宣言: 'Declare nyugyoku',
      举报对手: 'Report opponent',
      尚未走子: 'No moves yet',
      回放: 'Replay',
      观众进出提示: 'Spectator join/leave notices',
      请稍等: 'Please wait',
      轮到你走: 'Your turn',
      等待对手走子: 'Waiting for the opponent',
      同意: 'Agree',
      同意再来一局: 'Agree to rematch',
      已申请再来一局: 'Rematch requested',

      // ---- 设置面板 ----
      显示: 'Display',
      棋子: 'Pieces',
      音效: 'Sound',
      主题: 'Theme',
      深色: 'Dark',
      浅色: 'Light',
      跟随系统: 'Follow system',
      棋盘坐标: 'Board coordinates',
      上一步高亮: 'Highlight last move',
      行棋音效: 'Move sounds',
      触屏拖拽走子: 'Drag to move (touch)',
      打击风格: 'Impact style',
      '经典·碎金': 'Classic · Gold dust',
      '卡通·星爆': 'Cartoon · Star burst',
      '二次元·流光': 'Anime · Flowing light',
      棋子图集: 'Piece set',
      金輝: 'Kinki',
      凌雲: 'Ryoko',
      分钟提醒音: 'Minute reminder',
      读秒音: 'Byoyomi tick',
      落子音: 'Move sound',
      '对局 BGM': 'Game BGM',
      关闭音效: 'Off',
      默认: 'Default',
      开启: 'On',

      // ---- 棋谱/复盘 ----
      棋谱列表: 'Game list',
      复盘: 'Review',
      开始: 'Start',
      结束: 'End',
      上一步: 'Previous',
      下一步: 'Next',
      首手: 'First',
      末手: 'Last',
      书签: 'Bookmark',
      评论: 'Comment',
      变着: 'Variation',
      导入: 'Import',
      导出: 'Export',
      手数: 'Moves',
      结果: 'Result',
      对局时间: 'Played at',
      用时: 'Duration',
      导出KIF: 'Export KIF',
      导出CSA: 'Export CSA',

      // ---- 个人页 ----
      昵称: 'Name',
      等级: 'Level',
      战绩: 'Record',
      胜率: 'Win rate',
      赛事荣誉: 'Tournament honours',
      夺冠: 'Titles',
      亚军: 'Runner-up',
      四强: 'Top 4',
      参赛赛事: 'Tournaments entered',
      夺冠率: 'Title rate',
      还没有参加过赛事: 'No tournaments yet',
      '去「赛事」页报名，或自己办一场吧！': 'Sign up on the Tournaments page, or host one yourself!',
      编辑资料: 'Edit profile',
      头像: 'Avatar',
      保存修改: 'Save changes',

      // ---- 赛事 ----
      我的赛事: 'My tournaments',
      进行中: 'In progress',
      已结束: 'Finished',
      待审核: 'Pending review',
      已取消: 'Cancelled',
      报名: 'Sign up',
      取消报名: 'Withdraw',
      已报名: 'Signed up',
      报名名单: 'Entrants',
      待批准: 'Pending approval',
      批准: 'Approve',
      拒绝: 'Reject',
      全部批准: 'Approve all',
      开始比赛: 'Start tournament',
      取消赛事: 'Cancel tournament',
      存档赛事: 'Archive tournament',
      对阵表: 'Bracket',
      名次表: 'Standings',
      赛程: 'Schedule',
      冠军: 'Champion',
      轮空: 'Bye',
      主办: 'Host',
      主办人: 'Host',
      主办人管理面板: 'Organiser panel',
      管理员: 'Administrator',
      参赛人数: 'Players',
      创建赛事: 'Create tournament',
      赛事名称: 'Tournament name',
      举办理由: 'Reason for hosting',
      赛制: 'Format',
      单败淘汰: 'Single elimination',
      瑞士制: 'Swiss system',

      // ---- 登录/账号 ----
      登录: 'Sign in',
      退出登录: 'Sign out',
      用户名: 'Username',
      密码: 'Password',
      注册: 'Register',
      账号: 'Account',
      游客: 'Guest',
      升级为账号: 'Upgrade to an account',

      // ---- 常见服务端消息 ----
      '还没轮到你': 'Not your turn yet',
      '非法走法': 'Illegal move',
      '未知的手合割': 'Unknown handicap',
      '你已在对局中，请先结束当前对局': 'You are already in a game — finish it first',
      '对局尚未结束': 'The game is not over yet',
      '房间不存在': 'Room not found',
      '房间已满': 'Room is full',
      '需要密码': 'Password required',
      '密码错误': 'Wrong password',
      '请输入 6 位房间码': 'Enter the 6-character room code',
      '你不在对局中': 'You are not in a game',
      '对手已离开': 'The opponent left',
      '服务器内部错误': 'Internal server error',
      '网络异常，正在重连…': 'Network problem — reconnecting…',
      '已重新连接': 'Reconnected',
      '行动超时': 'Move timed out',
      '时间切れ': 'Out of time',
      该房间需要密码: 'This room requires a password',

      // ---- 页面标题与首页补充 ----
      'TDShogi · 在线将棋对战平台': 'TDShogi · Online shogi platform',
      'TDShogi · 猹狸的将棋道场': 'TDShogi · Shogi Dojo',
      '平台实时数据': 'Live platform stats',
      '三步开始': 'Get started in three steps',
      '棋钟：包干与每手读秒': 'Clocks: sudden death and per-move byoyomi',
      '常规时制为每方「10+0」包干用时；快棋采用「0+10」形式——不设总时长，每手棋 10 秒读秒，超时即负。时间耗尽前留意读秒提示音。':
        'The standard control is 10+0 sudden death per side; bullet uses 0+10 — no total time, 10 seconds per move, and running out loses. Listen for the byoyomi cue.',

      // ---- 大厅补充 ----
      '对战 · TDShogi': 'Play · TDShogi',
      对战大厅: 'Play lobby',
      '一键匹配在线对手，两人即开，实时对局。': 'Match with an online player instantly — two players and you are live.',
      开始匹配: 'Start matching',
      '正在寻找对手…': 'Looking for an opponent…',
      点击下方按钮取消: 'Press the button below to cancel',
      复制房间码: 'Copy room code',
      '等待对手加入后自动开局…': 'The game starts automatically once your opponent joins…',
      '输入好友提供的 6 位房间码加入对局。': 'Enter the 6-character code your friend gave you.',
      '进行中的对局（观战）': 'Games in progress (spectate)',
      '输入房间码，如 AB3X7Q': 'Enter the room code, e.g. AB3X7Q',

      // ---- 对局页补充 ----
      '对局 · TDShogi': 'Game · TDShogi',
      '👁 观战中': '👁 Spectating',
      '🔄 视角·先手': '🔄 View · Black',
      '🎤 感想战中': '🎤 Review mode',
      '🙋 我来演示': '🙋 Let me demonstrate',
      '🤝 交给对方': '🤝 Hand over',
      '↩️ 待った': '↩️ Take back',
      '🗑 清空推演': '🗑 Clear line',
      '⏭ 回到最新': '⏭ Back to latest',
      '✋ 自由摆棋': '✋ Free placement',
      '按规则行棋 · 不计入棋谱': 'Legal moves only · not saved to records',
      '观众（': 'Spectators (',
      提交举报: 'Submit report',
      '是否升变？': 'Promote?',
      不成: 'Don’t promote',
      成: 'Promote',
      '切换观战视角（先手 / 后手）': 'Switch viewpoint (Black / White)',
      音效开关: 'Sound on/off',
      '入玉宣言：玉在敌阵 + 敌阵内 10 枚以上 + 点数先手 28 / 后手 27 以上，且自己手番、未被王手 → 宣言方胜（AJSA 规则）':
        'Nyugyoku declaration: your king in the enemy camp, 10+ of your pieces in the enemy camp, 28 points (Black) or 27 (White), on your turn and not in check → the declaring side wins (AJSA rules).',
      '举报对手：作弊 / 辱骂 / 恶意挂机等': 'Report opponent: cheating / abuse / idling, etc.',
      '补充说明（可选）': 'Additional details (optional)',

      // ---- 赛事详情 ----
      '赛事详情 · TDShogi': 'Tournament · TDShogi',
      // 注意与上面的 `加载中` 是**两条**：原文一个带省略号一个不带，键必须与原文一致
      '加载中…': 'Loading…',

      // ---- 赛事列表 ----
      '赛事 · TDShogi': 'Tournaments · TDShogi',
      棋手赛事: 'Tournaments',
      '单败淘汰 / 瑞士制 · 报名满员自动开赛 · 赛事对局不计 ELO':
        'Single elimination / Swiss · starts automatically when full · tournament games are unrated',
      '🏆 我要创建赛事': '🏆 Create a tournament',
      '← 返回全部赛事': '← All tournaments',
      进行中的赛事: 'Ongoing tournaments',
      往期赛事: 'Past tournaments',
      赛事创建申请: 'Tournament application',
      '4 人': '4 players',
      '8 人': '8 players',
      '16 人': '16 players',
      '32 人': '32 players',
      '瑞士制（积分编排）': 'Swiss system',
      '循环赛（待实装）': 'Round-robin (not yet available)',
      '轮数（瑞士制）': 'Rounds (Swiss)',
      '按人数自动（推荐）': 'Automatic by player count (recommended)',
      '3 轮': '3 rounds',
      '4 轮': '4 rounds',
      '5 轮': '5 rounds',
      '6 轮': '6 rounds',
      '7 轮': '7 rounds',
      '8 轮': '8 rounds',
      '9 轮': '9 rounds',
      '瑞士制按积分逐轮配对（强者遇强者、不重复对阵），没有淘汰——输一两场仍有机会。':
        'Swiss pairs players by score each round (strong vs strong, no repeat pairings) with no elimination — losing a game or two still leaves you in it.',
      '人数为奇数时，每轮积分最低且未轮空过的一人轮空（视同胜）。':
        'With an odd number of players, the lowest-scoring player who has not yet had a bye sits out (counted as a win).',
      '举办理由（10–200 字，管理员据此审核）': 'Why you are hosting (10–200 chars; admins review this)',
      报名开始: 'Registration opens',
      报名结束: 'Registration closes',
      比赛开始: 'Play starts',
      比赛结束: 'Play ends',
      '报名需我审核（关闭则报名即参赛）': 'I approve sign-ups (if off, signing up is entering)',
      提交后进入: 'Submitting sends it to',
      管理员审核: 'admin review',
      '，通过后才开放报名。': ', and registration opens only after approval.',
      主办人不会自动参赛: 'The host does not enter automatically',
      // ⚠️ 译文**首尾不要带空白**（排版用的空白属于标记层，不该进词典）。
      //    带空白曾是 2026-09-20 "切语言卡死浏览器"的燃料，见 `nodeContent()` 的说明。
      '——想下棋请另外报名。': '— sign up separately if you want to play.',
      '时间未填写的项视为「不限」。': 'Any time field left empty means “no limit”.',
      提交申请: 'Submit application',
      '如：暑期棋王赛': 'e.g. Summer Shogi Cup',
      '说明办赛目的、面向人群、赛程安排等': 'Describe the purpose, the intended players, the schedule, etc.',

      // ---- 个人页 ----
      '个人 · TDShogi': 'Profile · TDShogi',
      '当前为游客身份。注册账号后，你的对局、积分与棋谱将绑定到账号，可在任意浏览器登录继续。注册会保留当前游客的全部数据。':
        'You are playing as a guest. Register and your games, rating and records attach to the account, usable from any browser. Your current guest data is kept.',
      注册新账号: 'Register a new account',
      注册并保留游客数据: 'Register and keep guest data',
      已有账号登录: 'Sign in to an existing account',
      '已登录账号 · ID:': 'Signed in · ID:',
      '游客账号 · ID:': 'Guest · ID:',
      改名: 'Rename',
      '🎨 换头像': '🎨 Change avatar',
      '选一个头像（点击即生效）': 'Pick an avatar (applies immediately)',
      'ELO 积分': 'ELO rating',
      '📋 我的资料': '📋 My details',
      手机号: 'Phone',
      '（不公开显示，仅管理员可见）': '(not public — admins only)',
      '棋风（公开显示）': 'Style (public)',
      不设定: 'Not set',
      '居飞车·急战': 'Static rook · rapid attack',
      '居飞车·持久战': 'Static rook · slow game',
      振飞车: 'Ranging rook',
      力战型: 'Fighting style',
      奇袭型: 'Surprise style',
      接受型: 'Counter style',
      '注册日期：': 'Registered:',
      保存资料: 'Save details',
      对局数: 'Games',
      平: 'D',
      'ELO 走势': 'ELO trend',
      最近对局: 'Recent games',
      // ---- 个人页 Tab（2026-10-04 棋谱并入个人页，Tab 化单一入口）----
      概览: 'Overview',
      装扮: 'Items',
      我的装扮: 'My items',
      '用户名（2-16 字符）': 'Username (2–16 characters)',
      // ⚠️ 2026-10-02 体验修复（i18n key 漂移）：注册页占位符已是「密码（至少 8 位）」
      //    （服务端 `MIN_PASSWORD = 8`），词典却还停在「至少 4 位」——键对不上，
      //    英文界面会漏翻成中文。这里把键与译文一并修正。
      '密码（至少 8 位）': 'Password (at least 8 characters)',
      确认密码: 'Confirm password',
      点击更换头像: 'Click to change avatar',
      '修改名字（12 字内）': 'Change name (up to 12 characters)',
      '11 位手机号，留空清除': '11-digit phone number; leave empty to clear',
      // ---- 2026-10-02 体验修复新增文案（账号名说明 / 多标签同步 / 连接未就绪 / 登出提示）----
      '账号名不可更改（与注册用户名一致）；如需更换请联系管理员。':
        'The account name cannot be changed — it is your sign-in username. Contact an admin if you need a different one.',
      '身份已在其他标签页变更，正在刷新…': 'Your identity changed in another tab — refreshing…',
      '连接尚未就绪，请稍后再试': 'The connection is not ready yet, please try again shortly',
      '已退出登录，已切换为游客身份': 'Signed out — switched back to guest',

      // ---- 棋谱广场 ----
      '棋谱广场 · TDShogi': 'Gallery · TDShogi',
      '🏆 棋谱广场': '🏆 Gallery',
      '管理员精选的公开棋谱（赛事名局、经典对局）。点击任一局进入复盘。':
        'Public records picked by the admins (tournament highlights, classic games). Click one to review it.',
      全部标签: 'All tags',
      搜索: 'Search',
      '搜索双方名 / 标题 / 赛事': 'Search players / title / event',

      // ---- 棋谱列表 ----
      '棋谱 · TDShogi': 'Games · TDShogi',
      棋谱管理: 'My games',
      '🌐 棋谱广场 →': '🌐 Gallery →',
      '对局记录（仅自己的）': 'Your games only',
      全部结果: 'All results',
      先手胜: 'Black wins',
      后手胜: 'White wins',
      检索: 'Search',
      重置: 'Reset',
      '点击任意棋谱进入「复盘器」，可前进/后退、加书签、写评论、保存变着，并导出 KIF/CSA。':
        'Click any record to open the reviewer: step back and forth, add bookmarks and comments, save variations, and export KIF/CSA.',
      从左侧选择棋谱进入复盘器: 'Pick a record on the left to start reviewing',
      感想战式的复盘分析: 'Review and analysis',
      浏览公开棋谱: 'Browse the gallery',
      '关键词（选手名）': 'Keyword (player name)',
      '开局（如 7g7f,3c3d）': 'Opening moves (e.g. 7g7f,3c3d)',
      '手数范围（如 20-80）': 'Move range (e.g. 20-80)',
      // ---- 棋谱检索台（records-console.js 动态文案，2026-10-04 并入个人页）----
      // ⚠️ 词表按「整段文本节点精确匹配」翻译：`开局 ` / `{n} 手` / `{n} 局` / `进入复盘 →`
      //    都是拼接出来的，由 records-console.js 显式走 `I18N.t()`；
      //    `🌐 公开` / `🔒 私有` / 空结果提示是独立文本节点，DOM 扫描会自动翻译。
      '暂无匹配的对局。完成对局后可在此检索与复盘。':
        'No matching games yet — finish a game and you can search and review it here.',
      '{n} 手': '{n} moves',
      '{n} 局': '{n} games',
      '开局 ': 'Opening',
      '🌐 公开': '🌐 Public',
      '🔒 私有': '🔒 Private',
      '进入复盘 →': 'Review →',
      // 棋谱并入个人页后新增的静态标签（profile.html）
      对局记录与检索: 'Game records & search',
      全部棋谱: 'All games',

      // ---- 复盘器 ----
      '复盘 · TDShogi': 'Review · TDShogi',
      // ---- 引擎分析（1.6）----
      '引擎分析': 'Engine analysis',
      '尚未分析': 'Not analyzed yet',
      '开始分析': 'Analyze',
      '排队中…': 'Queued…',
      '分析中…': 'Analyzing…',
      '已完成': 'Done',
      '重试': 'Retry',
      '分析状态读取失败': 'Failed to load analysis status',
      '分析请求失败': 'Analysis request failed',
      '当前浏览器不支持本地引擎': 'This browser does not support the local engine',
      '分析失败：{reason}': 'Analysis failed: {reason}',
      '共 {n} 手': '{n} moves',
      '不精确': 'Inaccuracy',
      '失误': 'Mistake',
      '恶手': 'Blunder',
      '深度 {n}': 'Depth {n}',
      '评估曲线': 'Evaluation graph',
      '评估在浏览器本地完成；仅分析已结束棋谱，不提供实时支招。':
        'Analysis runs locally in your browser. Only finished games are analyzed; live hints are never provided.',
      '加载棋谱中…': 'Loading record…',
      返回棋谱列表: 'Back to game list',
      先手: 'Black',
      後手: 'White',
      '🔄 翻转视角': '🔄 Flip viewpoint',
      '🛡️ 管理员：对局信息与展示设置': '🛡️ Admin: game info and visibility',
      标题: 'Title',
      轮次: 'Round',
      对局日期: 'Date',
      '标签（逗号分隔）': 'Tags (comma separated)',
      先手展示名: 'Black display name',
      後手展示名: 'White display name',
      结果说明: 'Result note',
      广场置顶: 'Pin in gallery',
      简介: 'Description',
      保存对局信息: 'Save game info',
      '私有（仅谱主可见）': 'Private (owner only)',
      '公开（广场可见）': 'Public (visible in gallery)',
      应用可见性: 'Apply visibility',
      // ⚠️ 这里只能写带全角冒号的原文：`显示`（设置面板的分组标题）已经在上面定义过，
      // 再写一遍会被**静默覆盖**（后写的同名字段会静默盖掉先写的）。
      '显示：': 'Show:',
      日式: 'Japanese',
      '◀ 上一手': '◀ Previous',
      '下一手 ▶': 'Next ▶',
      '末手 ⏭': 'Last ⏭',
      '✋ 自由摆放': '✋ Free placement',
      '↩️ 撤销摆放': '↩️ Undo placement',
      当前手: 'Current move',
      '↪ 添加变着': '↪ Add variation',
      保存变着: 'Save variation',
      本手已存在变着: 'A variation already exists here',
      '切换先手 / 后手视角': 'Switch Black / White viewpoint',
      展示在广场卡片上的一句话说明: 'One-line note shown on the gallery card',
      '在当前局面上自由摆放棋子（草稿，不入谱）': 'Place pieces freely on the current position (a draft, not recorded)',
      '评论当前手…': 'Comment on this move…',
      '走法 USI，如 7g7f 或 P*5e': 'Move in USI, e.g. 7g7f or P*5e',
      '说点什么…': 'Say something…',

      // ---- 2026-09-20 收尾补充（个人页入口 / 荣誉 / 举报按钮）----
      // ⚠️ 尾部符号**不在**宽松匹配的范围内（只处理"前缀 emoji"与空白），
      // 所以带尾巴的原文要各自登记一条。
      '查看详情 →': 'View details →',
      举报: 'Report',
      '查看个人页 →': 'View profile →',
      '正在查看个人页：': 'Viewing profile:',
      返回我的个人页: 'Back to my profile',
      '玩家 · ID: {id}': 'Player · ID: {id}',
      参赛: 'Entered',
      人工裁定: 'Awarded by admin',
      和: 'Draw',
      '已报名赛事，等这届赛程结束后会出现在这里。':
        'You are entered in a tournament; it will show up here once that tournament ends.',

      // ---- JS 提示语 / 动态按钮文案（2026-09-23 补齐，来源：`npm run i18n --js`）----
      // 这些大多走 `UI.toast()`，而 toast 会对整句调 `t()`（见 util.js 注释），
      // 所以**补一条就翻一条**；带变量的那几条在调用点用 `t('… {n} …', {n})`。
      '10分钟 + 30秒': '10 min + 30 sec',
      '15分钟 + 60秒': '15 min + 60 sec',
      '· 观战': '· Spectating',
      '⚠️ 断线 · 60秒内未重连将判你获胜': '⚠️ Disconnected · you win if it does not reconnect within 60 s',
      '✋ 自由摆棋中（本地草稿，不入谱不同步）': '✋ Free placement (local draft; not recorded or synced)',
      不限: 'No limit',
      两次输入的密码不一致: 'The two passwords do not match',
      '举办理由至少 10 个字（管理员据此审核）':
        'Reason for hosting: at least 10 characters (the admin reviews it)',
      '你好，请多指教': 'Hello, nice to meet you',
      '你已进入观战，欢迎交流！': 'You are now spectating — feel free to chat!',
      保存失败: 'Save failed',
      '保存失败，请重试': 'Save failed, please try again',
      '再来一局？': 'Play another game?',
      初始局面无法加书签: 'The starting position cannot be bookmarked',
      '加入成功，对局开始！': 'Joined — the game begins!',
      加载失败: 'Load failed',
      匹配: 'Match',
      '匹配成功！对局开始': 'Match found — the game begins',
      头像已更新: 'Avatar updated',
      '好棋！': 'Good move!',
      对局信息已保存: 'Game info saved',
      对方: 'Opponent',
      已公开到棋谱广场: 'Published to the game gallery',
      '已公开（广场可见）': 'Public (visible in the gallery)',
      已加书签: 'Bookmark added',
      已取消书签: 'Bookmark removed',
      已存档: 'Archived',
      已批准报名: 'Entry approved',
      已拒绝: 'Rejected',
      已拒绝报名: 'Entry rejected',
      已移出该报名者: 'Entry removed',
      已设为私有: 'Set to private',
      已退出登录: 'Signed out',
      '当前轮到 先手▲': 'Turn: Sente ▲',
      '当前轮到 後手△': 'Turn: Gote △',
      '房间密码需 4-8 位': 'Room password must be 4–8 characters',
      '房间已创建，等待对手加入': 'Room created — waiting for an opponent',
      报名中: 'Open for entry',
      '报名已提交，等待主办人批准': "Entry submitted — waiting for the organizer's approval",
      报名成功: 'Entry successful',
      '报名成功！名额已满，赛事自动开始':
        'Entry successful — the field is full, so the tournament starts automatically',
      报名结束时间必须晚于报名开始时间: 'Entry close must be after entry open',
      操作失败: 'Action failed',
      改名成功: 'Name changed',
      比赛开始时间不能早于报名结束时间: 'Start time cannot be earlier than entry close',
      比赛结束时间必须晚于比赛开始时间: 'End time must be after the start time',
      注册失败: 'Registration failed',
      '注册失败，请重试': 'Registration failed, please try again',
      演示: 'Demo',
      登录失败: 'Sign-in failed',
      '登录失败，请重试': 'Sign-in failed, please try again',
      '私人房间已创建，把房间码与密码发给好友':
        'Private room created — send the room code and password to your friend',
      稍等我一下: 'Give me a moment',
      网络错误: 'Network error',
      解说: 'Commentary',
      请填写用户名和密码: 'Please enter a username and password',
      请填写赛事名称: 'Please enter a tournament name',
      '请输入 6 位有效房间码': 'Please enter a valid 6-character room code',
      请输入名字: 'Please enter a name',
      谢谢指教: 'Thanks for the game',
      资料已保存: 'Profile saved',
      '赛事不存在，或已被删除。': 'This tournament does not exist or has been deleted.',
      '载入中…': 'Loading…',
      这手厉害: 'Great move',
      '链接里没有赛事 id，请从赛事列表进入。':
        'No tournament id in the link — please open it from the tournament list.',
      '🎤 正在由你演示（对方实时观看）': '🎤 You are playing the moves (the opponent watches live)',
      '🎤 正在由 {name} 演示': '🎤 {name} is playing the moves',
      '💤 演示暂停——点「我来演示」开始行棋':
        '💤 Demo paused — press "I will play the moves" to start moving',
      '🔄 视角·後手': '🔄 View · Gote',
      '🕐 审核中': '🕐 Under review',
      '🧑‍🔧 退出自由摆棋': '🧑‍🔧 Exit free placement',
      '（对阵已重算）': '(bracket recalculated)',
      '（已结束）': '(finished)',

      // ---- 补齐提取器修好后暴露的漏译 + 音效/BGM 选项（2026-09-26）----
      // 起因：i18n-report.js 的 stripComments 漏掉单行 `/* */` 的闭合，大段代码被当
      // 注释吃掉，报告一直假绿。修好后一次性暴露这批真缺口，逐条补齐。
      // 带 emoji 的词只收「去 emoji 的词干」（查词有 emoji 前缀宽松匹配，见 lookup）。
      '比赛中': 'In progress',
      '已通过': 'Approved',
      '你的报名被主办人拒绝': 'Your entry was rejected by the organizer',
      '举报已提交，管理员会尽快处理': 'Report submitted; an admin will review it shortly',
      '人数档位': 'Player count',
      '免审核（报名即参赛）': 'No approval needed (join instantly)',
      '关闭时用「点棋子 → 点目标格」两步走子，可减少误触': 'When off, moves take two taps (piece → square), reducing mis-taps',
      '创建赛事需要登录正式账号，请先登录': 'Creating a tournament needs a full account — please sign in first',
      '初始局面无法添加变着': 'Cannot add variations to the initial position',
      '初始局面无法评论': 'Cannot comment on the initial position',
      '删除这条评论？': 'Delete this comment?',
      '制勝': 'Victory',
      '取消赛事的原因（可留空）：': 'Reason for cancelling the tournament (optional):',
      '取消选手成绩': 'Disqualify player',
      '取消选手成绩：该选手所有对局判对手胜，并重算后续轮次': 'Disqualify: every game of this player becomes a loss and later rounds are recalculated',
      '变着已保存': 'Variation saved',
      '只能复盘自己的棋谱': 'You can only review your own games',
      '含吃子（音色更沉）': 'Includes captures (deeper tone)',
      '在聊天区显示「XX 进入/离开观战」；人多时可关掉避免刷屏': 'Show "XX joined/left" in chat; turn off in crowded rooms to avoid spam',
      '备注已更新': 'Note updated',
      '存档': 'Archive',
      '存档后主办人只读；系统也会在结束后 24 小时自动存档': 'After archiving it is read-only; the system also auto-archives 24h after the end',
      '审核拒绝': 'Reject',
      '审核通过': 'Approve',
      '对局开始！': 'Game started!',
      '对局结束': 'Game over',
      '局面尚未加载': 'Board not loaded yet',
      '已存档赛事仅管理员可编辑，且每次编辑都会留痕': 'Archived tournaments are admin-editable only, and every edit is logged',
      '已被移出': 'Removed',
      '已请求再来一局，等待对方同意…': 'Rematch requested, waiting for the opponent…',
      '已退出自由摆棋，回到推演谱最新一手': 'Left free placement; back to the latest analysis move',
      '开赛': 'Start event',
      '循环': 'Loop',
      '批准报名': 'Approve entry',
      '批准重赛（该场重打）': 'Approve rematch (replay this game)',
      '找不到可举报的对手': 'No opponent to report',
      '投了': 'Resigned',
      '报名审核': 'Entry review',
      '报名时间': 'Sign-up period',
      '报名被拒绝': 'Entry rejected',
      '拒绝报名': 'Reject entry',
      '接続切断': 'Disconnected',
      '提交创建申请': 'Submit creation request',
      '提交时间': 'Submitted at',
      '時間切れ': 'Time out',
      '本时剩余每跨过一个整分钟响一声': 'Chime at every whole minute of main time left',
      '棋子敲击': 'Piece strike',
      '棋盘四周显示 1–9 筋、一–九 段': 'Show 1–9 files and 一–九 ranks around the board',
      '棋谱不存在': 'Game record not found',
      '此身份已在其他窗口登录，本页已断开': 'This account signed in elsewhere; this page was disconnected',
      '没有可撤销的操作': 'Nothing to undo',
      '深层沉浸': 'Deep Immersion',
      '清空全部推演手，回到本谱终局局面？': 'Clear all analysis moves and return to the final position of this record?',
      '申请重赛': 'Request rematch',
      '登录后可报名参加本赛事。': 'Sign in to enter this tournament.',
      '确定开始比赛？开始后报名名单将被冻结。': 'Start the tournament? The entry list will be frozen.',
      '确定认输吗？': 'Resign now?',
      '空弦': 'Open String',
      '缺少棋谱 ID': 'Missing game record ID',
      '自由摆放已开启：移动/驹台放置/双击升变，翻页即丢弃': 'Free placement on: move / piece-stand placement / double-tap promote — discarded when paging',
      '自由摆放未开启': 'Free placement is off',
      '自由摆棋开启：任意移动/吃子/双击升变（本地草稿，不入谱不同步）': 'Free placement on: move / capture / double-tap promote (local draft, not saved to the record)',
      '詰み': 'Checkmate',
      '设置冠军': 'Set champion',
      '评论已保存': 'Comment saved',
      '评论已删除': 'Comment deleted',
      '评论已更新': 'Comment updated',
      '该对局已结束或不存在，即将返回大厅': 'This game is over or does not exist; returning to the lobby',
      '读秒每 10 秒报时；最后 10 秒逐秒': 'Byoyomi chimes every 10s, then every second in the last 10',
      '赛事备注（仅管理员可编辑，会记入编辑历史）：': 'Tournament note (admin-only, edits are logged):',
      '赛事已取消': 'Tournament cancelled',
      '赛事已存档': 'Tournament archived',
      '赛事已开始': 'Tournament started',
      '赛事结束': 'Tournament ended',
      '轮空直接晋级': 'Bye: advance without playing',
      '需主办人审核': 'Organizer approval required',
      '静弈': 'Quiet Game',
      '驳回重赛': 'Reject rematch',
      '默认关闭；对局进行中循环播放': 'Off by default; loops during play',
      '默认（合成音）': 'Default (synth)',
      '静音': 'Mute',
      '待主办人批准': 'Awaiting organizer approval',
      '待管理员审核': 'Awaiting admin review',
      '你已被主办人移出本赛事': 'You were removed from this tournament by the organizer',
      '已移出': 'Removed',

      // ---- 复盘分享 / 手数跳转 / 检索体验（task-6 新增，task-9 补翻） ----
      '跳转到': 'Jump to',
      '跳转': 'Go',
      '分享当前局面': 'Share position',
      '当前局面 SFEN（可粘贴到将棋引擎或打谱工具）': 'Current position SFEN (paste into a shogi engine or kifu tool)',
      '复盘链接（打开后直接定位到这一手）': 'Review link (opens directly at this move)',
      '复制 SFEN': 'Copy SFEN',
      '复制链接': 'Copy link',
      'SFEN 可粘贴到将棋引擎或打谱工具；私有棋谱的复盘链接仅谱主可打开。': 'SFEN can be pasted into shogi engines and kifu tools. A private record\'s review link only opens for its owner.',
      '第 {n} 手': 'Move {n}',
      '请输入要跳转的手数（0 为初始局面）': 'Enter a move number to jump to (0 = starting position)',
      '手数需为 0–{n} 的整数': 'Move number must be an integer from 0 to {n}',
      '手数超出范围：0–{n}': 'Move number out of range: 0–{n}',
      '请先退出自由摆放，再分享棋谱局面': 'Exit free placement before sharing the record position',
      '暂无可复制的局面 SFEN': 'No position SFEN available to copy',
      '复制失败，请手动选择文本复制': 'Copy failed — select the text and copy it manually',
      '检索中…': 'Searching…',
      '已显示最近 {n} 局（可用筛选缩小范围）': 'Showing the latest {n} games (narrow it down with filters)',
      '开局格式应为 USI 序列，如 7g7f,3c3d（可用空格或逗号分隔）': 'Opening must be a USI move sequence, e.g. 7g7f,3c3d (spaces or commas allowed)',
      '手数范围起点不能大于终点，如 20-80': 'The move range start cannot exceed the end, e.g. 20-80',
      '手数格式应为 20-80、20- 或 -80（只填数字表示至少该手数）': 'Use 20-80, 20- or -80 for moves (a single number means at least that many)',
      '检索超时，请检查网络后重试': 'Search timed out. Check your connection and try again.',
      '没有找到匹配的棋谱。可尝试放宽筛选条件，或点击「重置」查看全部对局。': 'No matching records. Try loosening the filters, or click Reset to see all games.',
      '暂无对局记录。完成对局后可在此检索与复盘。': 'No games yet. Finished games will appear here for search and review.',

      // ---- 练习棋盘（public/js/practice.js，本轮新页面） ----
      '将死': 'Checkmate',
      '困毙': 'Stalemate',
      '千日手': 'Repetition draw',
      '連続王手の千日手': 'Perpetual-check draw',
      '连续王手千日手': 'Perpetual-check draw',
      '练习棋盘 · TDShogi': 'Practice board · TDShogi',
      '同屏双人 · 标准将棋 · 不登录、不记战绩、不计分': 'Two players on one screen · Standard shogi · No sign-in, no records, no rating',
      '正在准备棋盘…': 'Preparing the board…',
      '行棋中': 'To move',
      '这手可以升变，请选择：': 'This move can promote. Choose:',
      '升变': 'Promote',
      '不升变': 'Don\'t promote',
      '重试加载': 'Retry loading',
      '同屏双人轮流走子：点击棋子再点合法落点，持驹可打入；可悔棋、重新开始或翻转棋盘。练习局不登录、不记战绩、不计分、不保存棋谱，也不会匹配对手或调用 AI。': 'Two players take turns on one screen: tap a piece, then a legal destination; pieces in hand can be dropped. You can undo, restart or flip the board. Practice games need no sign-in, are unrated, do not affect your record, are not saved as game records, and never match you with opponents or call an AI.',
      '上方玩家': 'Top player',
      '下方玩家': 'Bottom player',
      '练习操作': 'Practice controls',
      '选择是否升变': 'Choose promotion',
      '网络异常，请检查连接后重试。': 'Network error. Check your connection and try again.',
      '请求失败，请稍后重试。': 'Request failed. Please try again later.',
      '先手行棋': 'Black to move',
      '后手行棋': 'White to move',
      '对局结束，可悔棋或重新开始。': 'Game over. You can undo or restart.',
      '王手！请应将。': 'Check! Respond to the check.',
      '点击棋子选择走法；点持驹可打入。': 'Tap a piece to choose a move; tap a piece in hand to drop it.',
      '棋盘加载失败，请重试。': 'Failed to load the board. Please try again.',
      '正在恢复局面…': 'Restoring the position…',
      '正在确认走法…': 'Confirming the move…',
      '走法提交失败，请重试。': 'Failed to submit the move. Please try again.',
      '请选择是否升变。': 'Choose whether to promote.',
      '已悔棋。': 'Move taken back.',
      '已重新开始，轮到先手行棋。': 'Restarted. Black to move.',
      '请求超时，请检查网络后重试。': 'Request timed out. Check your network and try again.',

      // ---- 联机可靠性提示（play.js / play-views.js / lobby.js 本轮新增） ----
      '正在连接服务器…': 'Connecting to server…',
      '连接已断开，正在重连…（已断开 {sec} 秒 · 第 {attempt} 次尝试）': 'Connection lost. Reconnecting… (disconnected {sec}s · attempt {attempt})',
      '连接已断开，正在重连…（第 {attempt} 次尝试）': 'Connection lost. Reconnecting… (attempt {attempt})',
      '连接已断开，正在重连…': 'Connection lost. Reconnecting…',
      '正在重新获取对局状态（第 {n} 次重试）…': 'Refreshing the game state… (retry {n})',
      '已连接，正在同步对局…': 'Connected. Syncing the game…',
      '对局状态同步失败': 'Game state sync failed',
      '即将返回大厅…': 'Returning to the lobby…',
      '走子已发送（{usi}），等待服务器确认…': 'Move sent ({usi}). Waiting for server confirmation…',
      '对局状态同步失败，请检查网络后重试': 'Could not sync the game state. Check your network and try again.',
      '走子确认超时，正在重新同步对局状态…': 'Move confirmation timed out. Resyncing the game state…',
      '操作确认超时，正在重新同步对局状态…': 'Action confirmation timed out. Resyncing the game state…',
      '当前未连接服务器，走子未发送，请稍后重试': 'Not connected to the server — your move was not sent. Please try again.',
      '网络刚刚中断，走子未发送，请稍后重试': 'The network just dropped — your move was not sent. Please try again.',
      '上一项操作仍在确认中，请稍候…': 'The previous action is still pending. Please wait…',
      '当前未连接服务器，操作未发送，请稍后重试': 'Not connected to the server — the action was not sent. Please try again.',
      '网络刚刚中断，操作未发送，请稍后重试': 'The network just dropped — the action was not sent. Please try again.',
      '请求超时，请检查网络后重试': 'Request timed out. Check your network and try again.',
      '连接已断开，正在重连…（第 {n} 次尝试）重连后将自动继续匹配': 'Connection lost. Reconnecting… (attempt {n}) Matchmaking will resume automatically after reconnecting.',
      '连接已断开，正在重连…重连后将自动继续匹配': 'Connection lost. Reconnecting… Matchmaking will resume automatically after reconnecting.',
      '已等待 {n} 秒…（超过 30 秒仍未匹配可点取消后重试）': 'Waiting… {n}s (if it takes over 30 seconds, you can cancel and try again)',
      '正在寻找 {name} 对手…': 'Looking for a {name} opponent…',
      '已重新连接，正在返回进行中的对局…': 'Reconnected. Returning to your game in progress…',
      '重连后未能恢复匹配，请重新点击「开始匹配」': 'Matchmaking could not be resumed after reconnecting. Click "Start matching" again.',
      '等待房间已失效（断线过久或房间已关闭），请重新创建': 'The waiting room has expired (disconnected too long or the room was closed). Please create a new one.',

      // ---- 对局页 / 大厅既有界面文案补齐（原缺 en/ja，本轮一并补全） ----
      '撤销': 'Undo',
      '宣言': 'Declare',
      '再来': 'Rematch',
      '退出对局或观战并返回大厅': 'Leave the game or spectating and return to the lobby',
      '取得演示权：由你按规则走棋演示（不入正式棋谱）': 'Take over the demo: play legal moves to demonstrate (not saved to the official record)',
      '把演示权交给对方': 'Hand the demo controls to the opponent',
      '撤销一手（推演谱为空时回退原谱一手）': 'Undo one move (falls back to the previous recorded move if there are no demo moves)',
      '清空当前推演，回到原谱': 'Clear the current demo line and return to the original record',
      '跳到推演谱最新一手': 'Jump to the latest demo move',
      '向对手发起再来一局': 'Ask the opponent for a rematch',
      '自由摆棋：不校验规则、不入谱，可随意摆放棋子': 'Free placement: arrange pieces freely without legality checks or saving to the record',
      '认输：本局立即判负并结束': 'Resign: end the game immediately as a loss',
      '把举报提交给管理员审核': 'Submit the report for an admin to review',
      '取消并收起举报表单': 'Cancel and close the report form',
      'play-views.js 必须在 play.js 之前加载（脚本顺序错了）': 'play-views.js must load before play.js (wrong script order)',
      '赛事对局离开不会判负，但棋钟会继续走；可稍后从赛事页回来继续。确定离开吗？': 'Leaving a tournament game does not forfeit it, but the clock keeps running; you can come back from the tournament page later. Leave now?',
      '退出将对局判负（相当于认输），确定退出吗？': 'Leaving counts as a loss (same as resigning). Leave anyway?',
      '对局结束：': 'Game over:',
      '赛事对局正在计时，刷新/关闭后可稍后从赛事页回来继续': 'Tournament game in progress — the clock is running. After refreshing or closing, you can resume from the tournament page later.',
      '对局进行中，离开/刷新将判负（相当于认输）': 'Game in progress — leaving or refreshing counts as a loss (same as resigning)',
      '对局进行中，离开本页将被判负（相当于认输）。确定离开吗？': 'A game is in progress. Leaving this page counts as a loss (same as resigning). Leave anyway?',
      '断线 · 赛事局不判负，等待重连…': 'Disconnected · Tournament games do not forfeit; waiting to reconnect…',
      '选手断线 · 等待重连…': 'Player disconnected · Waiting to reconnect…',
      '退出观战': 'Leave spectating',
      '退出观战并返回大厅': 'Leave spectating and return to the lobby',
      '离开对局页（赛事局不判负，可稍后回来；棋钟继续走）': 'Leave the game page (tournament games do not forfeit; come back later — the clock keeps running)',
      '退出对局（普通对局判负）并返回大厅': 'Leave the game (regular games count as a loss) and return to the lobby',
      '举报类别尚未加载，请稍后再试': 'Report categories are not loaded yet. Please try again shortly.',
      '对手暂未响应，可稍后重试': 'The opponent has not responded yet. You can try again later.',
      '开始赛事': 'Start tournament',
      '平手（标准开局）': 'Even game (standard start)',
      '让子局：': 'Handicap game:',
      '房主执上手（少子的那一方）并先走': 'The host plays the stronger side (with fewer pieces) and moves first',
      '私人房间已创建，把房间码发给好友': 'Private room created. Send the room code to a friend.',
      '你的身份已在另一处进入对局，已退出匹配': 'Your identity entered a game elsewhere, so matchmaking was cancelled',
      '房间已关闭': 'Room closed',
      '赛事对局已创建，祝好运！': 'Tournament game created. Good luck!',
      '对手发起了赛事对局，正在进入…': 'Your opponent started the tournament game. Entering…',
      '对阵': 'Matchup',
      '房间还在等待对手，离开将关闭房间。确定离开吗？': 'The room is still waiting for an opponent. Leaving will close it. Leave anyway?',

      // ---- 首页既有动态行（ELO 战标签） ----
      'ELO 战': 'ELO rated',
    },

    /**
     * 日本語。
     *
     * ⚠️ 与 en 不同，**这里有一条"与原文完全相同"是正常的**：本项目的界面文案大量沿用了
     * 将棋术语（先手/後手/詰み/香落ち/二枚落ち/入玉/持将棋…），而这些词在日语里就是原样。
     * 所以"译文不许与原文相同"那条**只对 en 生效**；
     * ja 换了一条更合适的自检：**不许出现明显的简体字**（飞/车/让/时/图/详…），
     * 那才说明是"从中文抄过来忘了改成日文写法"。
     */
    ja: {
      // ---- ナビゲーション・共通 ----
      首页: 'ホーム',
      对战: '対局',
      棋谱: '棋譜',
      赛事: '大会',
      竞技场: 'アリーナ',
      个人: 'マイページ',
      管理后台: '管理コンソール',
      切换主题: 'テーマ切替',
      设置: '設定',
      语言: '言語',
      菜单: 'メニュー',
      通知: '通知',
      通知中心: '通知センター',
      全部已读: 'すべて既読',
      没有未读通知: '未読の通知はありません',
      暂时没有通知: '通知はまだありません',
      登录账号后查看通知: 'ログインすると通知を確認できます',
      '好友与约战': '友達と対局申請',
      '登录后可使用好友、关注和约战。': 'ログインすると友達・フォロー・対局申請が使えます。',
      '加好友': '友達追加',
      '关注': 'フォロー',
      '拉黑': 'ブロック',
      '好友': '友達',
      '约战': '対局申請',
      '关注 / 粉丝': 'フォロー / フォロワー',
      '已拉黑': 'ブロック中',
      '账号 ID 或用户名': 'アカウントIDまたはユーザー名',
      '暂无好友': '友達はまだいません',
      '异步长局': '非同期対局',
      '每步 1/3/7 天，适合跨时区与忙时对局。': '1手1/3/7日、時差や忙しい人向けの対局です。',
      '对手账号 ID 或用户名': '相手のアカウントIDまたはユーザー名',
      '邀请对局': '対局に招待',
      '执先': '先手',
      '执后': '後手',
      '返回列表': '一覧へ戻る',
      '中止对局': '対局を中止',
      '同意和棋': '和棋に同意',
      '拒绝和棋': '和棋を拒否',
      '提和': '和棋を提案',
      '暂无长局。输入对手账号发起一局。': '非同期対局はまだありません。相手を入力して開始してください。',
      '研究收藏': '研究コレクション',
      '开局统计': '戦法・囲い統計',
      '新建研究': '研究を作成',
      '研究标题': '研究タイトル',
      '私密': '非公開',
      '公开': '公開',
      '打开': '開く',
      '收藏棋谱': '棋譜を追加',
      '棋谱 ID': '棋譜ID',
      '还没有研究。': '研究はまだありません。',
      '还没有收藏棋谱。': '保存した棋譜はまだありません。',
      '暂无公开棋谱数据。': '公開棋譜のデータはまだありません。',
      '创建竞技场': 'アリーナを作成',
      '名称': '名称',
      '{n} 分钟': '{n}分',
      '每 {n} 分钟配对': '{n}分ごとにマッチング',
      '{n} 人': '{n}人',
      '第 {n} 轮': '第{n}ラウンド',
      '下一轮': '次のラウンド',
      '我主办': '主催',
      '10秒快棋': '10秒将棋',
      '配对间隔': 'マッチング間隔',
      '对局时制': '持ち時間',
      '积分榜': '順位表',
      '最近轮次': '最近のラウンド',
      '全部竞技场': 'すべてのアリーナ',
      '退出': '退出',
      '题库': '詰将棋',
      '每日诘将棋': '毎日の詰将棋',
      '查看': '表示',
      '已读': '既読',
      '收藏到研究': '研究に保存',
      '选择研究': '研究を選択',
      '备注（可选）': 'メモ（任意）',
      '收藏': '保存',
      '棋谱广场': '棋譜ギャラリー',
      '共 {n} 局': '{n}局',
      '开局 / 战法：': '戦法・囲い：',
      '清除': 'クリア',
      '个人 · 游客': 'マイページ · ゲスト',
      '个人 · 已登录账号': 'マイページ · ログイン中',
      复制: 'コピー',
      已复制: 'コピーしました',
      确定: 'OK',
      取消: 'キャンセル',
      关闭: '閉じる',
      返回: '戻る',
      保存: '保存',
      刷新: '更新',
      加载中: '読み込み中…',
      '加载中…': '読み込み中…',
      暂无: 'なし',
      暂无数据: 'データがありません',
      没有数据: 'データがありません',
      查看详情: '詳細を見る',
      在线: 'オンライン',
      离线: 'オフライン',
      未知: '不明',
      无名棋士: '名無し',
      系统: 'システム',
      你: 'あなた',

      // ---- 持ち時間 ----
      '10 分钟包干（标准比赛）': '10分切れ負け（標準）',
      '15 分钟 + 60 秒读秒': '15分 + 60秒秒読み',
      '10 分钟 + 30 秒读秒': '10分 + 30秒秒読み',
      '10 秒快棋': '10秒将棋',
      '10分钟包干': '10分',
      '15分+60秒': '15分+60秒',
      '10分+30秒': '10分+30秒',
      '10秒': '10秒',

      // ---- ホーム ----
      天锻将棋道场: '天鍛将棋道場',
      开始对局: '対局を始める',
      随机观战: 'ランダム観戦',
      个人主页: 'マイページ',
      练习棋盘: '練習盤',
      '同屏对弈，随时悔棋': '一台で対局、待ったも自由',
      '同屏双人 · 标准将棋 · 不记战绩': '一台で二人対局・平手・戦績対象外',
      后手: '後手',
      悔棋: '待った',
      重新开始: '最初から',
      翻转棋盘: '盤面反転',
      着法记录: '指し手',
      总榜: '総合',
      标准: '標準',
      极速: '超早指し',
      排行榜时制: '持ち時間別ランキング',
      '正在加载排行榜…': 'ランキングを読み込み中…',
      '排行榜加载失败，请稍后重试': 'ランキングの読み込みに失敗しました。もう一度お試しください。',
      '首页数据加载失败，请稍后重试': 'ホームの更新に失敗しました。もう一度お試しください。',
      暂无公告: 'お知らせはありません',
      暂无对局记录: '対局記録はありません',
      '还没有完成的对局 —— 第一局就等你来下！': 'まだ終局した対局がありません。最初の一局を指してみましょう。',
      '10 分钟包干（标准）': '10分切れ負け',
      '平手：双方对等开局；选择让子则由上手（先手）少若干枚棋子。': '平手は同じ条件での対局です。駒落ちでは上手が駒を減らして指します。',
      '（不计 ELO · 设了密码才需密码加入）': '（レート対象外・パスワードは設定時のみ必要）',
      '查看赛程、报名与对阵': '日程・参加申込・組み合わせ',
      '浏览公开棋谱，逐手复盘': '公開棋譜を一手ずつ再生',
      '管理账号、战绩与装扮': 'アカウント・戦績・着せ替え',
      '匹配在线对手，或用房间码与好友对局。': '対戦相手を探すか、部屋コードで友達と対局できます。',
      '日本将棋 · 在线实时对战 · 免注册即刻对局': '本将棋・オンライン対局・登録不要ですぐ指せる',
      '⚔️ 开始对局': '⚔️ 対局をはじめる',
      '🎲 随机观战': '🎲 ランダム観戦',
      在线人数: 'オンライン',
      对局中: '対局中',
      等待对局: '対局待ち',
      复盘中: '検討中',
      累计棋谱: '総棋譜数',
      三步开始你的将棋之旅: '3ステップではじめよう',
      立即开局: 'すぐに対局',
      '无需注册，打开就能玩。快速匹配在线对手，或生成房间码邀请好友来一局。':
        '登録不要ですぐ指せます。オンラインの相手とクイックマッチ、または部屋コードで友達を招待。',
      登记账号: 'アカウント登録',
      '注册正式账号，ELO 评级、胜绩与全部棋谱永久保存，游客数据可一键升级迁移。':
        '登録するとELOレーティング・戦績・棋譜が保存され、ゲストのデータもそのまま引き継げます。',
      复盘精进: '検討で上達',
      '每局自动存为标准 KIF/CSA 棋谱，复盘器支持书签、评论与变着研究。':
        '対局はKIF/CSA形式で自動保存。検討機能ではブックマーク・コメント・変化が使えます。',
      系统公告: 'お知らせ',
      ELO排行榜: 'ELOランキング',
      最新对局战报: '最新の対局結果',
      '查看我的棋谱 →': '自分の棋譜 →',
      将棋规则速查: '将棋のルール早見',
      '目标：将死对方的王（玉将）': '目的：相手の玉を詰ませる',
      '升变：进入敌阵可强化棋子': '成り：敵陣に入ると駒が強くなる',
      '打入：吃掉的棋子归你使用': '打つ：取った駒は自分の持ち駒',

      // ---- ロビー ----
      快速匹配: 'クイックマッチ',
      '点击后自动与在线棋手配对，无需房间码': '押すとオンラインの相手と自動でマッチングします（部屋コード不要）',
      '寻找对手中…': '対戦相手を探しています…',
      取消匹配: 'マッチング解除',
      创建房间: '部屋を作る',
      '生成 6 位房间码，邀请好友加入对局。': '6桁の部屋コードで友達を招待できます。',
      比赛时间: '持ち時間',
      '手合割（让子）': '手合割（駒落ち）',
      '不让子：双方各 20 枚，房主随机执先手，计入 ELO。':
        '駒落ちなし：お互い20枚、部屋主が先後ランダム、レーティング対象。',
      '🔒 私人房间': '🔒 プライベート部屋',
      '（不计 ELO，经验照常 · 不开放观战）': '（レーティング対象外・経験値は加算・観戦不可）',
      '房间密码（4-8 位，可留空表示不设密码）': '部屋パスワード（4〜8文字、空欄なら設定なし）',
      加入房间: '部屋に参加',
      '输入 6 位房间码': '6桁の部屋コードを入力',
      房间码: '部屋コード',
      房间号: '部屋コード',
      加入: '参加',
      观战: '観戦',
      '👁 观战（用房间码）': '👁 観戦（部屋コード）',
      进行中的对局: '対局中',
      '进行中的对局（观战）': '対局中（観戦）',
      '当前没有进行中的对局': '対局中の部屋はありません',
      人观战: '人観戦',
      房间对局: '部屋対局',
      快速对局: 'クイック対局',
      对战大厅: '対戦ロビー',
      '一键匹配在线对手，两人即开，实时对局。': 'オンラインの相手とすぐ対局できます。',
      开始匹配: 'マッチング開始',
      正在寻找对手中: '対戦相手を探しています…',
      '正在寻找对手…': '対戦相手を探しています…',
      点击下方按钮取消: '下のボタンでキャンセルできます',
      复制房间码: '部屋コードをコピー',
      '等待对手加入后自动开局…': '相手が入ると自動で対局が始まります…',
      '输入好友提供的 6 位房间码加入对局。': '友達から受け取った6桁の部屋コードを入力してください。',
      '输入房间码，如 AB3X7Q': '部屋コードを入力（例：AB3X7Q）',
      该房间需要密码: 'この部屋はパスワードが必要です',

      // ---- 手合割（駒落ち）----
      平手: '平手',
      香落ち: '香落ち',
      右香落ち: '右香落ち',
      角落ち: '角落ち',
      飛車落ち: '飛車落ち',
      飛香落ち: '飛香落ち',
      二枚落ち: '二枚落ち',
      四枚落ち: '四枚落ち',
      六枚落ち: '六枚落ち',
      八枚落ち: '八枚落ち',
      十枚落ち: '十枚落ち',
      让子: '駒落ち',
      上手: '上手',
      下手: '下手',
      参赛: '参加',
      人工裁定: '主催者裁定',

      // ---- 対局画面 ----
      房间: '部屋',
      对局: '対局',
      认输: '投了',
      再来一局: 'もう一局',
      请求再来一局: 'もう一局を申し込む',
      退出对局: '対局を退出',
      对手断线: '相手が切断しました',
      对手已断线: '相手が切断しています',
      '⚠️ 断线': '⚠️ 切断',
      '连接中…': '接続中…',
      对手: '相手',
      你已获胜: 'あなたの勝ち',
      你已落败: 'あなたの負け',
      和棋: '引き分け',
      未完成: '未完了',
      胜利: '勝ち',
      失败: '負け',
      胜: '勝ち',
      负: '負け',
      和: '分け',
      持驹: '持ち駒',
      观众: '観戦者',
      暂无观众: '観戦者はいません',
      操作: '操作',
      聊天: 'チャット',
      全部: 'すべて',
      发送: '送信',
      系统消息: 'システム',
      入玉宣言: '入玉宣言',
      举报对手: '相手を通報',
      举报: '通報',
      提交举报: '通報する',
      尚未走子: 'まだ指し手がありません',
      走子记录: '指し手',
      回放: '再生',
      '👁 观战中': '👁 観戦中',
      '🔄 视角·先手': '🔄 視点・先手',
      '🎤 感想战中': '🎤 検討中',
      '🙋 我来演示': '🙋 自分が動かす',
      '🤝 交给对方': '🤝 相手に渡す',
      '↩️ 待った': '↩️ 待った',
      '🗑 清空推演': '🗑 消去',
      '⏭ 回到最新': '⏭ 最新へ',
      '✋ 自由摆棋': '✋ 自由配置',
      '按规则行棋 · 不计入棋谱': 'ルール通りに指す・棋譜には残りません',
      观众进出提示: '観戦者の出入りを通知',
      '切换观战视角（先手 / 后手）': '観戦視点の切替（先手／後手）',
      音效开关: '効果音の切替',
      '补充说明（可选）': '補足（任意）',
      '说点什么…': '何か入力…',
      请稍等: 'しばらくお待ちください',
      轮到你走: 'あなたの番です',
      等待对手走子: '相手の着手を待っています',
      同意: '同意する',
      同意再来一局: 'もう一局に同意',
      已申请再来一局: 'もう一局を申し込みました',

      // ---- 設定 ----
      显示: '表示',
      棋子: '駒',
      音效: 'サウンド',
      主题: 'テーマ',
      深色: 'ダーク',
      浅色: 'ライト',
      跟随系统: 'システムに合わせる',
      棋盘坐标: '盤の座標',
      上一步高亮: '直前の手を強調',
      行棋音效: '着手音',
      触屏拖拽走子: 'タッチで駒を動かす',
      打击风格: '打撃スタイル',
      '经典·碎金': 'クラシック・金砂',
      '卡通·星爆': 'カートゥーン・星爆',
      '二次元·流光': 'アニメ・流光',
      棋子图集: '駒のデザイン',
      金輝: '金輝',
      凌雲: '凌雲',
      分钟提醒音: '分アラート',
      读秒音: '秒読み音',
      落子音: '着手音',
      '对局 BGM': '対局BGM',
      关闭音效: 'オフ',
      默认: '既定',
      开启: 'オン',

      // ---- 棋譜・検討 ----
      棋谱管理: '自分の棋譜',
      复盘: '検討',
      开始: '最初',
      结束: '最後',
      上一步: '前へ',
      下一步: '次へ',
      首手: '初手',
      末手: '最終手',
      书签: 'ブックマーク',
      评论: 'コメント',
      变着: '変化',
      导入: 'インポート',
      导出: 'エクスポート',
      手数: '手数',
      结果: '結果',
      对局时间: '対局日時',
      用时: '所要時間',
      导出KIF: 'KIF出力',
      导出CSA: 'CSA出力',
      棋手赛事: '大会',
      往期赛事: '過去の大会',
      进行中的赛事: '開催中の大会',

      // ---- マイページ ----
      昵称: '名前',
      等级: 'レベル',
      战绩: '戦績',
      胜率: '勝率',
      赛事荣誉: '大会の戦績',
      夺冠: '優勝',
      亚军: '準優勝',
      四强: 'ベスト4',
      参赛赛事: '参加大会',
      夺冠率: '優勝率',
      还没有参加过赛事: 'まだ大会に参加していません',
      编辑资料: 'プロフィール編集',
      头像: 'アイコン',
      保存修改: '変更を保存',
      'ELO 积分': 'ELOレーティング',
      对局数: '対局数',
      平: '分け',
      'ELO 走势': 'ELOの推移',
      最近对局: '最近の対局',
      // ---- マイページのタブ（2026-10-04 棋譜をマイページへ統合）----
      概览: '概要',
      装扮: 'アイテム',
      我的装扮: 'マイアイテム',
      用户名: 'ユーザー名',
      密码: 'パスワード',
      确认密码: 'パスワード（確認）',
      手机号: '電話番号',
      棋风: '棋風',
      注册日期: '登録日',
      保存资料: '保存',
      改名: '名前を変更',
      返回我的个人页: '自分のページへ戻る',
      '正在查看个人页：': 'このページを表示中：',
      '玩家 · ID: {id}': 'プレイヤー · ID: {id}',
      '查看个人页 →': 'マイページを見る →',

      // ---- 大会 ----
      我的赛事: '自分の大会',
      赛事创建申请: '大会の申請',
      待审核: '承認待ち',
      已取消: '中止',
      报名: '参加登録',
      取消报名: '参加取消',
      已报名: '参加済み',
      报名名单: '参加者',
      批准: '承認',
      拒绝: '拒否',
      全部批准: 'まとめて承認',
      开始比赛: '対局開始',
      取消赛事: '大会を中止',
      存档赛事: 'アーカイブ',
      对阵表: 'トーナメント表',
      名次表: '順位表',
      赛程: '日程',
      冠军: '優勝',
      轮空: '不戦勝',
      主办: '主催',
      主办人: '主催者',
      管理员: '管理者',
      参赛人数: '参加人数',
      创建赛事: '大会を作成',
      赛事名称: '大会名',
      赛制: '形式',
      单败淘汰: 'トーナメント',
      瑞士制: 'スイス式',
      轮数: 'ラウンド数',
      报名开始: '参加受付開始',
      报名结束: '参加受付終了',
      比赛开始: '対局開始',
      比赛结束: '対局終了',
      提交申请: '申請する',
      '如：暑期棋王赛': '例：サマー将棋選手権',
      单败淘汰瑞士制: 'トーナメント／スイス式',
      '单败淘汰 / 瑞士制 · 报名满员自动开赛 · 赛事对局不计 ELO':
        'トーナメント／スイス式・定員で自動開始・大会の対局はレーティング対象外',
      循环赛待实装: 'リーグ戦（未実装）',
      '循环赛（待实装）': 'リーグ戦（未実装）',
      '瑞士制（积分编排）': 'スイス式',
      详情: '詳細',

      // ---- 棋譜広場 ----
      搜索: '検索',
      全部标签: 'すべてのタグ',
      棋谱列表: '棋譜一覧',

      // ---- ログイン・アカウント ----
      登录: 'ログイン',
      退出登录: 'ログアウト',
      注册: '登録',
      账号: 'アカウント',
      游客: 'ゲスト',
      已有账号登录: 'アカウントでログイン',
      注册新账号: '新しいアカウントを作る',
      注册并保留游客数据: '登録してゲストデータを引き継ぐ',

      // ---- サーバーからの主なメッセージ ----
      还没轮到你: 'まだあなたの番ではありません',
      非法走法: '反則手です',
      未知的手合割: '不明な手合割です',
      '你已在对局中，请先结束当前对局': 'すでに対局中です。先に今の対局を終えてください',
      对局尚未结束: '対局はまだ終わっていません',
      房间不存在: '部屋が見つかりません',
      房间已满: '部屋が満員です',
      需要密码: 'パスワードが必要です',
      密码错误: 'パスワードが違います',
      '请输入 6 位房间码': '6桁の部屋コードを入力してください',
      你不在对局中: '対局中ではありません',
      对手已离开: '相手が退出しました',
      服务器内部错误: 'サーバーエラー',
      '网络异常，正在重连…': '通信エラー、再接続しています…',
      已重新连接: '再接続しました',
      行动超时: '手番が切れました',
      '时间切れ': '時間切れ',

      // ---- ページタイトル ----
      'TDShogi · 在线将棋对战平台': 'TDShogi · オンライン将棋対局',
      'TDShogi · 猹狸的将棋道场': 'TDShogi · 将棋道場',
      '对战 · TDShogi': '対局 · TDShogi',
      '对局 · TDShogi': '対局 · TDShogi',
      '棋谱 · TDShogi': '棋譜 · TDShogi',
      '赛事 · TDShogi': '大会 · TDShogi',
      '赛事详情 · TDShogi': '大会詳細 · TDShogi',
      '个人 · TDShogi': 'マイページ · TDShogi',
      '复盘 · TDShogi': '検討 · TDShogi',
      // ---- エンジン分析（1.6）----
      '引擎分析': 'エンジン分析',
      '尚未分析': '未分析',
      '开始分析': '分析開始',
      '排队中…': '待機中…',
      '分析中…': '分析中…',
      '已完成': '完了',
      '重试': '再試行',
      '分析状态读取失败': '分析状態の取得に失敗しました',
      '分析请求失败': '分析リクエストに失敗しました',
      '当前浏览器不支持本地引擎': 'このブラウザはローカルエンジンに対応していません',
      '分析失败：{reason}': '分析に失敗しました：{reason}',
      '共 {n} 手': '全 {n} 手',
      '不精确': '不正確',
      '失误': 'ミス',
      '恶手': '悪手',
      '深度 {n}': '深さ {n}',
      '评估曲线': '評価グラフ',
      '评估在浏览器本地完成；仅分析已结束棋谱，不提供实时支招。':
        '分析はお使いのブラウザ内で実行されます。終局した棋譜のみを対象とし、対局中の助言は行いません。',
      '棋谱广场 · TDShogi': '棋譜広場 · TDShogi',
      平台实时数据: 'リアルタイム統計',
      三步开始: '3ステップではじめる',

      // ---- ホーム：ルール早見・時計の説明 ----
      '轮流走子，攻击对方的王使其无路可逃即为「詰み」（将死）获胜。被将军时必须应将；本平台服务端自动判定王手与将死。':
        '交互に手を指し、相手の玉を逃げ場のない状態にすれば「詰み」で勝ちです。王手は必ず受けます。王手・詰みの判定はサーバーが行います。',
      '棋子进入、离开或在对方三段阵地内移动时可以选择升变（翻面）：飞车→龙王、角行→龙马、银将/桂马/香车/步兵均获得金将走法。玉与金不能升变。':
        '敵陣に入る・出る・敵陣内で動くときに成れます（裏返す）：飛車→竜王、角行→竜馬、銀将・桂馬・香車・歩は金将の動きになります。玉と金は成れません。',
      '吃掉的对方棋子放入自己的驹台，之后可在任意空格「打入」重新上战场——这是将棋最独特的规则（二步、打步詰等禁手已由服务端校验）。':
        '取った相手の駒は自分の持ち駒になり、空いているマスに「打つ」ことができます。将棋ならではのルールです（二歩・打ち歩詰めなどの禁じ手はサーバーが判定します）。',
      '棋钟：包干与每手读秒': '時計：切れ負けと秒読み',
      '常规时制为每方「10+0」包干用时；快棋采用「0+10」形式——不设总时长，每手棋 10 秒读秒，超时即负。时间耗尽前留意读秒提示音。':
        '通常は1人「10+0」の切れ負け方式、10秒将棋は「0+10」形式（総持ち時間なし・1手10秒の秒読み・切れたら負け）です。時間がなくなる前に秒読み音にご注意ください。',

      // ---- 対局画面の残り ----
      '观众（': '観戦者（',
      '是否升变？': '成りますか？',
      不成: '不成',
      成: '成',
      '举报对手：作弊 / 辱骂 / 恶意挂机等': '相手を通報：不正行為・暴言・放置など',
      '入玉宣言：玉在敌阵 + 敌阵内 10 枚以上 + 点数先手 28 / 后手 27 以上，且自己手番、未被王手 → 宣言方胜（AJSA 规则）':
        '入玉宣言：玉が敵陣にあり、敵陣内に自分の駒が10枚以上、点数が先手28点／後手27点以上、自分の手番で王手されていない → 宣言側の勝ち（AJSAルール）',

      // ---- マイページの残り ----
      '当前为游客身份。注册账号后，你的对局、积分与棋谱将绑定到账号，可在任意浏览器登录继续。注册会保留当前游客的全部数据。':
        '現在はゲストです。アカウントを登録すると対局・レーティング・棋譜がアカウントに紐づき、どのブラウザからでもログインして続けられます。ゲストのデータはそのまま引き継がれます。',
      '已登录账号 · ID:': 'ログイン中 · ID:',
      '游客账号 · ID:': 'ゲスト · ID:',
      '🎨 换头像': '🎨 アイコン変更',
      '选一个头像（点击即生效）': 'アイコンを選ぶ（クリックで反映）',
      '📋 我的资料': '📋 プロフィール',
      '（不公开显示，仅管理员可见）': '（非公開・管理者のみ閲覧可）',
      '棋风（公开显示）': '棋風（公開）',
      不设定: '未設定',
      '居飞车·急战': '居飛車・急戦',
      '居飞车·持久战': '居飛車・持久戦',
      振飞车: '振り飛車',
      力战型: '力戦型',
      奇袭型: '奇襲型',
      接受型: '受け型',
      '注册日期：': '登録日：',
      '用户名（2-16 字符）': 'ユーザー名（2〜16文字）',
      '密码（至少 8 位）': 'パスワード（8文字以上）',
      点击更换头像: 'クリックしてアイコンを変更',
      '修改名字（12 字内）': '名前を変更（12文字以内）',
      '11 位手机号，留空清除': '11桁の電話番号（空欄で削除）',
      '账号名不可更改（与注册用户名一致）；如需更换请联系管理员。':
        'アカウント名は変更できません（ログイン用ユーザー名と同じです）。変更が必要な場合は管理者にご連絡ください。',
      '身份已在其他标签页变更，正在刷新…': '別のタブで身元が変更されました。再読み込みします…',
      '连接尚未就绪，请稍后再试': 'まだ接続できていません。しばらくしてからお試しください',
      '已退出登录，已切换为游客身份': 'ログアウトしました（ゲストに戻りました）',
      'ELO 与经验需为整数': 'ELOと経験値は整数で入力してください',
      'ELO/经验已保存': 'ELOと経験値を保存しました',

      // ---- 大会の残り ----
      '🏆 我要创建赛事': '🏆 大会を作成する',
      '← 返回全部赛事': '← 大会一覧へ戻る',
      '4 人': '4人',
      '8 人': '8人',
      '16 人': '16人',
      '32 人': '32人',
      '轮数（瑞士制）': 'ラウンド数（スイス式）',
      '按人数自动（推荐）': '人数に応じて自動（推奨）',
      '3 轮': '3ラウンド',
      '4 轮': '4ラウンド',
      '5 轮': '5ラウンド',
      '6 轮': '6ラウンド',
      '7 轮': '7ラウンド',
      '8 轮': '8ラウンド',
      '9 轮': '9ラウンド',
      '瑞士制按积分逐轮配对（强者遇强者、不重复对阵），没有淘汰——输一两场仍有机会。':
        'スイス式は勝ち点順に毎ラウンド組み合わせます（強豪同士・再対戦なし）。敗退はなく、1〜2敗でも優勝の可能性が残ります。',
      '人数为奇数时，每轮积分最低且未轮空过的一人轮空（视同胜）。':
        '参加者が奇数の場合、各ラウンドで勝ち点が最も低く、まだ不戦勝のない人が不戦勝になります（勝ちとして扱います）。',
      '举办理由（10–200 字，管理员据此审核）': '開催理由（10〜200字・管理者が確認します）',
      '报名需我审核（关闭则报名即参赛）': '参加に主催者の承認が必要（オフなら参加＝受付）',
      提交后进入: '送信すると',
      管理员审核: '管理者の承認',
      '，通过后才开放报名。': 'へ回り、承認後に参加受付が始まります。',
      主办人不会自动参赛: '主催者は自動では参加しません',
      '——想下棋请另外报名。': '— 指したい場合は別途お申し込みください。',
      '时间未填写的项视为「不限」。': '未入力の項目は「制限なし」とみなします。',
      '说明办赛目的、面向人群、赛程安排等': '開催の目的・対象・日程などを記入してください',
      已通过审核: '承認しました',
      已拒绝: '拒否しました',

      // ---- 棋譜一覧・広場 ----
      '🌐 棋谱广场 →': '🌐 棋譜広場 →',
      '对局记录（仅自己的）': '自分の対局のみ',
      全部结果: 'すべての結果',
      先手胜: '先手の勝ち',
      后手胜: '後手の勝ち',
      检索: '検索',
      重置: 'リセット',
      '点击任意棋谱进入「复盘器」，可前进/后退、加书签、写评论、保存变着，并导出 KIF/CSA。':
        '棋譜をクリックすると検討画面が開きます。前後の移動・ブックマーク・コメント・変化の保存、KIF/CSAの書き出しができます。',
      从左侧选择棋谱进入复盘器: '左の一覧から棋譜を選んでください',
      感想战式的复盘分析: '検討・感想戦モード',
      浏览公开棋谱: '公開棋譜を見る',
      '关键词（选手名）': 'キーワード（対局者名）',
      '开局（如 7g7f,3c3d）': '序盤（例：7g7f,3c3d）',
      '手数范围（如 20-80）': '手数範囲（例：20-80）',
      // ---- 棋譜検索台（records-console.js の動的文言、2026-10-04 マイページへ統合）----
      // ⚠️ `开局 ` / `{n} 手` / `{n} 局` / `进入复盘 →` は連結されるため records-console.js 側で
      //    明示的に `I18N.t()` を通す。`🌐 公开` / `🔒 私有` と空結果の案内は独立ノードなので自動翻訳。
      '暂无匹配的对局。完成对局后可在此检索与复盘。':
        '一致する対局はありません。対局を終えるとここで検索・検討できます。',
      '{n} 手': '{n} 手',
      '{n} 局': '{n} 局',
      '开局 ': '序盤',
      '🌐 公开': '🌐 公開',
      '🔒 私有': '🔒 非公開',
      '进入复盘 →': '検討へ →',
      // マイページ統合で追加された静的ラベル（profile.html）
      对局记录与检索: '対局記録と検索',
      全部棋谱: 'すべての棋譜',
      '🏆 棋谱广场': '🏆 棋譜広場',
      '管理员精选的公开棋谱（赛事名局、经典对局）。点击任一局进入复盘。':
        '管理者が選んだ公開棋譜（大会の名局・名対局）。クリックすると検討が開きます。',
      '搜索双方名 / 标题 / 赛事': '対局者名・タイトル・大会で検索',

      // ---- 検討画面 ----
      加载棋谱中: '棋譜を読み込み中…',
      '加载棋谱中…': '棋譜を読み込み中…',
      返回棋谱列表: '棋譜一覧へ戻る',
      先手: '先手',
      後手: '後手',
      '🔄 翻转视角': '🔄 視点を反転',
      '🛡️ 管理员：对局信息与展示设置': '🛡️ 管理者：対局情報と公開設定',
      标题: 'タイトル',
      轮次: 'ラウンド',
      对局日期: '対局日',
      '标签（逗号分隔）': 'タグ（カンマ区切り）',
      先手展示名: '先手の表示名',
      後手展示名: '後手の表示名',
      结果说明: '結果の説明',
      广场置顶: '広場でピン留め',
      简介: '紹介文',
      保存对局信息: '対局情報を保存',
      '私有（仅谱主可见）': '非公開（本人のみ）',
      '公开（广场可见）': '公開（広場に表示）',
      应用可见性: '公開設定を適用',
      '显示：': '表示：',
      日式: '日本語',
      '◀ 上一手': '◀ 前へ',
      '下一手 ▶': '次へ ▶',
      '末手 ⏭': '最終手 ⏭',
      '✋ 自由摆放': '✋ 自由配置',
      '↩️ 撤销摆放': '↩️ 配置を戻す',
      当前手: '現在の手',
      '↪ 添加变着': '↪ 変化を追加',
      保存变着: '変化を保存',
      本手已存在变着: 'この手には既に変化があります',
      '切换先手 / 后手视角': '先手／後手の視点を切替',
      展示在广场卡片上的一句话说明: '広場のカードに出す一行説明',
      '在当前局面上自由摆放棋子（草稿，不入谱）': '現在の局面に自由に駒を置く（下書き・棋譜には残りません）',
      '评论当前手…': 'この手にコメント…',
      '走法 USI，如 7g7f 或 P*5e': 'USI形式の指し手（例：7g7f、P*5e）',

      // ---- JS 提示語・動的ボタン文言（2026-09-23 追加、出典：`npm run i18n --js`）----
      // 大半は `UI.toast()` 経由で、toast が文全体を `t()` に掛ける（util.js 参照）。
      // 変数つきの数件は**呼び出し側**で `t('… {name} …', {name})` の形にしてある。
      '10分钟 + 30秒': '10分 + 30秒',
      '15分钟 + 60秒': '15分 + 60秒',
      '· 观战': '· 観戦',
      '⚠️ 断线 · 60秒内未重连将判你获胜': '⚠️ 切断 · 60秒以内に再接続しない場合、あなたの勝ちになります',
      '✋ 自由摆棋中（本地草稿，不入谱不同步）': '✋ 自由配置中（ローカルの下書き・棋譜に残らず同期もしません）',
      不限: '制限なし',
      两次输入的密码不一致: 'パスワードが一致しません',
      '举办理由至少 10 个字（管理员据此审核）': '開催理由は10文字以上（管理者が確認します）',
      '你好，请多指教': 'よろしくお願いします',
      '你已进入观战，欢迎交流！': '観戦に入りました。お気軽にどうぞ！',
      保存失败: '保存に失敗しました',
      '保存失败，请重试': '保存に失敗しました。もう一度お試しください',
      '再来一局？': 'もう一局指しますか？',
      初始局面无法加书签: '初期局面にはブックマークできません',
      '加入成功，对局开始！': '参加しました。対局開始！',
      加载失败: '読み込みに失敗しました',
      匹配: 'マッチング',
      '匹配成功！对局开始': 'マッチング成立！対局開始',
      头像已更新: 'アイコンを更新しました',
      '好棋！': '好手！',
      对局信息已保存: '対局情報を保存しました',
      对方: '相手',
      已公开到棋谱广场: '棋譜広場に公開しました',
      '已公开（广场可见）': '公開（広場に表示）',
      已加书签: 'ブックマークに追加しました',
      已取消书签: 'ブックマークを解除しました',
      已存档: 'アーカイブ済み',
      已批准报名: '参加を承認しました',
      已拒绝报名: '参加を拒否しました',
      已移出该报名者: 'その参加者を外しました',
      已设为私有: '非公開にしました',
      已退出登录: 'ログアウトしました',
      '当前轮到 先手▲': '現在の手番：先手▲',
      '当前轮到 後手△': '現在の手番：後手△',
      '房间密码需 4-8 位': '部屋パスワードは4〜8文字です',
      '房间已创建，等待对手加入': '部屋を作成しました。相手の参加を待っています',
      报名中: '参加受付中',
      '报名已提交，等待主办人批准': '参加を申請しました。主催者の承認を待っています',
      报名成功: '参加できました',
      '报名成功！名额已满，赛事自动开始': '参加できました！定員に達したため、大会は自動的に始まります',
      报名结束时间必须晚于报名开始时间: '参加受付終了は参加受付開始より後にしてください',
      操作失败: '操作に失敗しました',
      改名成功: '名前を変更しました',
      比赛开始时间不能早于报名结束时间: '対局開始は参加受付終了より早くできません',
      比赛结束时间必须晚于比赛开始时间: '対局終了は対局開始より後にしてください',
      注册失败: '登録に失敗しました',
      '注册失败，请重试': '登録に失敗しました。もう一度お試しください',
      演示: 'デモ',
      登录失败: 'ログインに失敗しました',
      '登录失败，请重试': 'ログインに失敗しました。もう一度お試しください',
      '私人房间已创建，把房间码与密码发给好友':
        'プライベート部屋を作成しました。部屋コードとパスワードを友達に送ってください',
      稍等我一下: 'ちょっと待ってください',
      网络错误: '通信エラー',
      解说: '解説',
      请填写用户名和密码: 'ユーザー名とパスワードを入力してください',
      请填写赛事名称: '大会名を入力してください',
      '请输入 6 位有效房间码': '有効な6桁の部屋コードを入力してください',
      请输入名字: '名前を入力してください',
      谢谢指教: 'ありがとうございました',
      资料已保存: 'プロフィールを保存しました',
      '赛事不存在，或已被删除。': '大会が存在しないか、削除されています。',
      '载入中…': '読み込み中…',
      这手厉害: '見事な一手',
      '链接里没有赛事 id，请从赛事列表进入。': 'リンクに大会IDがありません。大会一覧から開いてください。',
      '🎤 正在由你演示（对方实时观看）': '🎤 あなたが動かしています（相手はリアルタイムで観戦中）',
      '🎤 正在由 {name} 演示': '🎤 {name} が動かしています',
      '💤 演示暂停——点「我来演示」开始行棋':
        '💤 デモは一時停止中。「自分が動かす」を押すと指せます',
      '🔄 视角·後手': '🔄 視点・後手',
      '🕐 审核中': '🕐 審査中',
      '🧑‍🔧 退出自由摆棋': '🧑‍🔧 自由配置を終了',
      '（对阵已重算）': '（組み合わせを再計算しました）',
      '（已结束）': '（終了）',
      // `--js` 扫描才暴露的两条：en 词典里早有（In progress / Finished），ja 漏了
      进行中: '進行中',
      已结束: '終了',

      // ---- 2026-09-26：与 en 同批补齐（提取器修复后暴露的漏译 + 音效/BGM 选项）----
      '比赛中': '対戦中',
      '已通过': '承認済み',
      '你的报名被主办人拒绝': 'あなたの参加申込は主催者に拒否されました',
      '举报已提交，管理员会尽快处理': '通報を送信しました。管理者がまもなく対応します',
      '人数档位': '人数枠',
      '免审核（报名即参赛）': '承認不要（申込後すぐに参加可能）',
      '关闭时用「点棋子 → 点目标格」两步走子，可减少误触': 'オフにすると「駒をタップ→升目をタップ」の2手で指せます。誤タップが減ります',
      '创建赛事需要登录正式账号，请先登录': '大会の作成には正式アカウントが必要です。先にログインしてください',
      '初始局面无法添加变着': '初期局面には変化手を追加できません',
      '初始局面无法评论': '初期局面にはコメントできません',
      '删除这条评论？': 'このコメントを削除しますか？',
      '制勝': '制勝',
      '取消赛事的原因（可留空）：': '大会を中止する理由（入力は任意）：',
      '取消选手成绩': '選手の成績を取り消す',
      '取消选手成绩：该选手所有对局判对手胜，并重算后续轮次': '成績を取り消す：この選手の全対局は不戦敗とし、以降のラウンドを再計算します',
      '变着已保存': '変化手を保存しました',
      '只能复盘自己的棋谱': '自分の棋譜のみ復盤できます',
      '含吃子（音色更沉）': '駒取りの音付き（より低く）',
      '在聊天区显示「XX 进入/离开观战」；人多时可关掉避免刷屏': 'チャットに「XX が観戦に入室/退室」を表示。人が多いときはオフにできます',
      '备注已更新': 'メモを更新しました',
      '存档': 'アーカイブ',
      '存档后主办人只读；系统也会在结束后 24 小时自动存档': 'アーカイブ後は主催者も読み取り専用。終了24時間後に自動アーカイブされます',
      '审核拒绝': '審査却下',
      '审核通过': '審査承認',
      '对局开始！': '対局開始！',
      '对局结束': '対局終了',
      '局面尚未加载': '局面はまだ読み込まれていません',
      '已存档赛事仅管理员可编辑，且每次编辑都会留痕': 'アーカイブ済み大会は管理者のみ編集可能で、編集ごとに履歴が残ります',
      '已被移出': '移出されました',
      '已请求再来一局，等待对方同意…': '再戦を申し込みました。相手の同意を待っています…',
      '已退出自由摆棋，回到推演谱最新一手': '自由配置を終了し、検討の最新手に戻りました',
      '开赛': '大会開始',
      '循环': 'ループ',
      '批准报名': '参加を承認',
      '批准重赛（该场重打）': '再戦を承認（この対局を再実施）',
      '找不到可举报的对手': '通報できる相手が見つかりません',
      '投了': '投了',
      '报名审核': '参加審査',
      '报名时间': '申込期間',
      '报名被拒绝': '参加申込は拒否されました',
      '拒绝报名': '参加を拒否',
      '接続切断': '接続切断',
      '提交创建申请': '作成申請を送信',
      '提交时间': '送信日時',
      '時間切れ': '時間切れ',
      '本时剩余每跨过一个整分钟响一声': '本残りが1分ごとに一音鳴ります',
      '棋子敲击': '駒の音',
      '棋盘四周显示 1–9 筋、一–九 段': '盤の周囲に筋（1–9）・段（一–九）を表示',
      '棋谱不存在': '棋譜が見つかりません',
      '此身份已在其他窗口登录，本页已断开': 'このアカウントは別のウィンドウでログインしました。本ページは切断されました',
      '没有可撤销的操作': '元に戻せる操作がありません',
      '深层沉浸': '深層没入',
      '清空全部推演手，回到本谱终局局面？': '検討手をすべて消して終局局面に戻りますか？',
      '申请重赛': '再戦を申請',
      '登录后可报名参加本赛事。': 'ログインするとこの大会に参加申込できます。',
      '确定开始比赛？开始后报名名单将被冻结。': '大会を開始しますか？開始後は参加者が固定されます。',
      '确定认输吗？': '投了しますか？',
      '空弦': '空弦',
      '缺少棋谱 ID': '棋譜 ID がありません',
      '自由摆放已开启：移动/驹台放置/双击升变，翻页即丢弃': '自由配置オン：移動・駒台配置・ダブルタップ成り。ページ送りで破棄されます',
      '自由摆放未开启': '自由配置はオフです',
      '自由摆棋开启：任意移动/吃子/双击升变（本地草稿，不入谱不同步）': '自由配置オン：自由な移動・取り・ダブルタップ成り（ローカル下書き、棋譜には残りません）',
      '詰み': '詰み',
      '设置冠军': '優勝者を設定',
      '评论已保存': 'コメントを保存しました',
      '评论已删除': 'コメントを削除しました',
      '评论已更新': 'コメントを更新しました',
      '该对局已结束或不存在，即将返回大厅': 'この対局は終了したか存在しません。ロビーに戻ります',
      '读秒每 10 秒报时；最后 10 秒逐秒': '秒読みは10秒ごと、最後の10秒は毎秒',
      '赛事备注（仅管理员可编辑，会记入编辑历史）：': '大会メモ（管理者のみ編集可、編集履歴に記録）：',
      '赛事已取消': '大会は中止されました',
      '赛事已存档': '大会をアーカイブしました',
      '赛事已开始': '大会は開始しました',
      '赛事结束': '大会終了',
      '轮空直接晋级': '不戦（BYE）で次へ進出',
      '需主办人审核': '主催者の承認が必要です',
      '静弈': '静弈',
      '驳回重赛': '再戦を却下',
      '默认关闭；对局进行中循环播放': '既定はオフ。対局中にループ再生',
      '默认（合成音）': '既定（合成音）',
      '静音': 'ミュート',
      '待批准': '承認待ち',
      '待主办人批准': '主催者の承認待ち',
      '待管理员审核': '管理者の審査待ち',
      '你已被主办人移出本赛事': 'あなたは主催者によりこの大会から移出されました',
      '已移出': '移出済み',

      // ---- 复盘分享 / 手数跳转 / 检索体验（task-6 新增，task-9 补翻） ----
      '跳转到': '移動先',
      '跳转': '移動',
      '分享当前局面': '現在の局面を共有',
      '当前局面 SFEN（可粘贴到将棋引擎或打谱工具）': '現在の局面 SFEN（将棋エンジンや棋譜ツールに貼り付けられます）',
      '复盘链接（打开后直接定位到这一手）': '検討リンク（開くとこの手に直接移動します）',
      '复制 SFEN': 'SFEN をコピー',
      '复制链接': 'リンクをコピー',
      'SFEN 可粘贴到将棋引擎或打谱工具；私有棋谱的复盘链接仅谱主可打开。': 'SFEN は将棋エンジンや棋譜ツールに貼り付けられます。非公開の棋譜の検討リンクは、棋譜の所有者のみ開けます。',
      '第 {n} 手': '第 {n} 手',
      '请输入要跳转的手数（0 为初始局面）': '移動する手数を入力してください（0 = 初期局面）',
      '手数需为 0–{n} 的整数': '手数は 0〜{n} の整数で入力してください',
      '手数超出范围：0–{n}': '手数が範囲外です：0〜{n}',
      '请先退出自由摆放，再分享棋谱局面': '局面を共有する前に、自由配置モードを終了してください',
      '暂无可复制的局面 SFEN': 'コピーできる局面 SFEN がありません',
      '复制失败，请手动选择文本复制': 'コピーに失敗しました。テキストを選択して手動でコピーしてください',
      '检索中…': '検索中…',
      '已显示最近 {n} 局（可用筛选缩小范围）': '最新 {n} 局を表示中（絞り込みで範囲を狭められます）',
      '开局格式应为 USI 序列，如 7g7f,3c3d（可用空格或逗号分隔）': '序盤は USI の手順で入力してください（例：7g7f,3c3d。空白やカンマ区切りも可）',
      '手数范围起点不能大于终点，如 20-80': '手数範囲の開始が終了を超えています（例：20-80）',
      '手数格式应为 20-80、20- 或 -80（只填数字表示至少该手数）': '手数は 20-80、20-、-80 の形式で入力してください（数字のみは「その手数以上」）',
      '检索超时，请检查网络后重试': '検索がタイムアウトしました。通信状況を確認して再試行してください',
      '没有找到匹配的棋谱。可尝试放宽筛选条件，或点击「重置」查看全部对局。': '条件に一致する棋譜がありません。条件を緩めるか、「リセット」で全対局を表示してください。',
      '暂无对局记录。完成对局后可在此检索与复盘。': '対局記録はまだありません。対局を終えると、ここで検索・検討できます。',

      // ---- 练习棋盘（public/js/practice.js，本轮新页面） ----
      '将死': '詰み',
      '困毙': '手詰まり',
      '千日手': '千日手',
      '連続王手の千日手': '連続王手の千日手',
      '连续王手千日手': '連続王手の千日手',
      '练习棋盘 · TDShogi': '練習盤 · TDShogi',
      '同屏双人 · 标准将棋 · 不登录、不记战绩、不计分': '一台で二人対局・平手・ログイン不要・戦績・レート対象外',
      '正在准备棋盘…': '盤面を準備しています…',
      '行棋中': '手番',
      '这手可以升变，请选择：': 'この手は成れます。選択してください：',
      '升变': '成る',
      '不升变': '成らない',
      '重试加载': '再読み込み',
      '同屏双人轮流走子：点击棋子再点合法落点，持驹可打入；可悔棋、重新开始或翻转棋盘。练习局不登录、不记战绩、不计分、不保存棋谱，也不会匹配对手或调用 AI。': '一台で二人が交互に指します。駒をタップしてから合法な移動先をタップし、持ち駒は打てます。待った・最初から・盤面反転も可能です。練習対局はログイン不要で、戦績やレートに反映されず、棋譜も保存されません。対戦相手とのマッチングも AI の呼び出しも行いません。',
      '上方玩家': '上のプレイヤー',
      '下方玩家': '下のプレイヤー',
      '练习操作': '練習操作',
      '选择是否升变': '成るか選択',
      '网络异常，请检查连接后重试。': '通信エラーです。接続を確認して再試行してください。',
      '请求失败，请稍后重试。': 'リクエストに失敗しました。しばらくしてから再試行してください。',
      '先手行棋': '先手番',
      '后手行棋': '後手番',
      '对局结束，可悔棋或重新开始。': '対局終了です。待ったか最初からやり直せます。',
      '王手！请应将。': '王手！応手してください。',
      '点击棋子选择走法；点持驹可打入。': '駒をタップして指し手を選択し、持ち駒をタップして打てます。',
      '棋盘加载失败，请重试。': '盤面の読み込みに失敗しました。再試行してください。',
      '正在恢复局面…': '局面を復元しています…',
      '正在确认走法…': '指し手を確認しています…',
      '走法提交失败，请重试。': '指し手の送信に失敗しました。再試行してください。',
      '请选择是否升变。': '成るかどうかを選択してください。',
      '已悔棋。': '待ったをしました。',
      '已重新开始，轮到先手行棋。': '最初からやり直しました。先手番です。',
      '请求超时，请检查网络后重试。': 'リクエストがタイムアウトしました。通信状況を確認して再試行してください',

      // ---- 联机可靠性提示（play.js / play-views.js / lobby.js 本轮新增） ----
      '正在连接服务器…': 'サーバーに接続しています…',
      '连接已断开，正在重连…（已断开 {sec} 秒 · 第 {attempt} 次尝试）': '接続が切断されました。再接続中…（{sec} 秒経過・{attempt} 回目の試行）',
      '连接已断开，正在重连…（第 {attempt} 次尝试）': '接続が切断されました。再接続中…（{attempt} 回目の試行）',
      '连接已断开，正在重连…': '接続が切断されました。再接続中…',
      '正在重新获取对局状态（第 {n} 次重试）…': '対局状態を再取得しています（{n} 回目の再試行）…',
      '已连接，正在同步对局…': '接続しました。対局を同期しています…',
      '对局状态同步失败': '対局状態の同期に失敗しました',
      '即将返回大厅…': 'ロビーに戻ります…',
      '走子已发送（{usi}），等待服务器确认…': '指し手を送信しました（{usi}）。サーバーの確認を待っています…',
      '对局状态同步失败，请检查网络后重试': '対局状態の同期に失敗しました。通信状況を確認して再試行してください',
      '走子确认超时，正在重新同步对局状态…': '指し手の確認がタイムアウトしました。対局状態を再同期しています…',
      '操作确认超时，正在重新同步对局状态…': '操作の確認がタイムアウトしました。対局状態を再同期しています…',
      '当前未连接服务器，走子未发送，请稍后重试': 'サーバーに接続されていないため、指し手は送信されませんでした。しばらくしてから再試行してください',
      '网络刚刚中断，走子未发送，请稍后重试': '通信が途切れたため、指し手は送信されませんでした。しばらくしてから再試行してください',
      '上一项操作仍在确认中，请稍候…': '前の操作を確認中です。しばらくお待ちください…',
      '当前未连接服务器，操作未发送，请稍后重试': 'サーバーに接続されていないため、操作は送信されませんでした。しばらくしてから再試行してください',
      '网络刚刚中断，操作未发送，请稍后重试': '通信が途切れたため、操作は送信されませんでした。しばらくしてから再試行してください',
      '请求超时，请检查网络后重试': 'リクエストがタイムアウトしました。通信状況を確認して再試行してください',
      '连接已断开，正在重连…（第 {n} 次尝试）重连后将自动继续匹配': '接続が切断されました。再接続中…（{n} 回目の試行）再接続後、マッチングを自動で再開します',
      '连接已断开，正在重连…重连后将自动继续匹配': '接続が切断されました。再接続中…再接続後、マッチングを自動で再開します',
      '已等待 {n} 秒…（超过 30 秒仍未匹配可点取消后重试）': '待機中… {n} 秒（30 秒を超えてもマッチしない場合は、キャンセルして再試行できます）',
      '正在寻找 {name} 对手…': '{name} の対戦相手を探しています…',
      '已重新连接，正在返回进行中的对局…': '再接続しました。進行中の対局に戻ります…',
      '重连后未能恢复匹配，请重新点击「开始匹配」': '再接続後にマッチングを再開できませんでした。「マッチング開始」をもう一度クリックしてください',
      '等待房间已失效（断线过久或房间已关闭），请重新创建': '待機中のルームが無効になりました（長時間の切断、またはルームが閉じられました）。もう一度作成してください',

      // ---- 对局页 / 大厅既有界面文案补齐（原缺 en/ja，本轮一并补全） ----
      '撤销': '待った',
      '宣言': '宣言',
      '再来': 'もう一局',
      '退出对局或观战并返回大厅': '対局・観戦を終了してロビーに戻る',
      '取得演示权：由你按规则走棋演示（不入正式棋谱）': '演示権を取得：ルールに沿って指して演示します（正式棋譜には残りません）',
      '把演示权交给对方': '演示権を相手に渡す',
      '撤销一手（推演谱为空时回退原谱一手）': '一手戻す（演示譜が空なら元の棋譜を一手戻す）',
      '清空当前推演，回到原谱': '現在の演示を消して元の棋譜に戻る',
      '跳到推演谱最新一手': '演示譜の最新手へ移動',
      '向对手发起再来一局': '相手に再戦を申し込む',
      '自由摆棋：不校验规则、不入谱，可随意摆放棋子': '自由配置：ルール検証なし・棋譜に残らず、駒を自由に置けます',
      '认输：本局立即判负并结束': '投了：この対局を即座に敗北として終了',
      '把举报提交给管理员审核': '通報を管理者の審査に提出',
      '取消并收起举报表单': '通報フォームを閉じる',
      'play-views.js 必须在 play.js 之前加载（脚本顺序错了）': 'play-views.js は play.js より先に読み込む必要があります（スクリプト順序エラー）',
      '赛事对局离开不会判负，但棋钟会继续走；可稍后从赛事页回来继续。确定离开吗？': '大会対局は離脱しても不戦敗になりませんが、時計は進み続けます。後で大会ページから戻れます。離れますか？',
      '退出将对局判负（相当于认输），确定退出吗？': '退出すると敗北扱い（投了と同じ）になります。退出しますか？',
      '对局结束：': '対局終了：',
      '赛事对局正在计时，刷新/关闭后可稍后从赛事页回来继续': '大会対局の計時中です。更新・閉じても、後で大会ページから再開できます。',
      '对局进行中，离开/刷新将判负（相当于认输）': '対局中です。離脱・更新すると敗北扱い（投了と同じ）になります',
      '对局进行中，离开本页将被判负（相当于认输）。确定离开吗？': '対局中です。このページを離れると敗北扱い（投了と同じ）になります。離れますか？',
      '断线 · 赛事局不判负，等待重连…': '切断 · 大会対局は不戦敗になりません。再接続を待っています…',
      '选手断线 · 等待重连…': '選手が切断 · 再接続を待っています…',
      '退出观战': '観戦を終了',
      '退出观战并返回大厅': '観戦を終了してロビーに戻る',
      '离开对局页（赛事局不判负，可稍后回来；棋钟继续走）': '対局ページを離れる（大会対局は不戦敗にならず、後で戻れます。時計は進み続けます）',
      '退出对局（普通对局判负）并返回大厅': '対局を退出してロビーに戻る（通常対局は敗北扱い）',
      '举报类别尚未加载，请稍后再试': '通報カテゴリがまだ読み込まれていません。しばらくしてから再試行してください',
      '对手暂未响应，可稍后重试': '相手がまだ応答していません。後でもう一度お試しください',
      '开始赛事': '大会を開始',
      '平手（标准开局）': '平手（標準配置）',
      '让子局：': '駒落ち：',
      '房主执上手（少子的那一方）并先走': 'ホストが上手（駒の少ない側）を持ち、先に指します',
      '私人房间已创建，把房间码发给好友': 'プライベートルームを作成しました。ルームコードを友達に送ってください',
      '你的身份已在另一处进入对局，已退出匹配': '同じアカウントが別の場所で対局を開始したため、マッチングを終了しました',
      '房间已关闭': 'ルームは閉じられました',
      '赛事对局已创建，祝好运！': '大会対局を作成しました。健闘を祈ります！',
      '对手发起了赛事对局，正在进入…': '相手が大会対局を開始しました。移動しています…',
      '对阵': '対戦',
      '房间还在等待对手，离开将关闭房间。确定离开吗？': 'ルームはまだ相手を待っています。離れると閉じられます。離れますか？',

      // ---- 首页既有动态行（ELO 战标签） ----
      'ELO 战': 'レート戦',
    },
  };

  // ==================================================================
  // 核心
  // ==================================================================
  const key = STORAGE_KEY;
  let locale = 'zh-CN';
  try {
    const saved = localStorage.getItem(key);
    if (saved && LOCALES.some((l) => l.id === saved)) locale = saved;
  } catch (_) { /* 隐私模式下 localStorage 会抛错：用默认语言即可，不影响对局 */ }

  /** 词条原文（DOM 节点原始中文）→ 避免切回中文时"查英文表" */
  const srcOf = new WeakMap();
  let observer = null;

  /** 去空白索引：中文排版里空格不承载语义，而「天锻将棋 道场」这类写法很常见 */
  const normIdx = {};
  function indexOf(l) {
    if (!normIdx[l]) {
      const m = new Map();
      for (const [k, v] of Object.entries(DICT[l] || {})) {
        const nk = k.replace(/\s+/g, '');
        if (!m.has(nk)) m.set(nk, v);
      }
      normIdx[l] = m;
    }
    return normIdx[l];
  }

  /** 开头的 emoji/图形字符（含变体选择符与 ZWJ），如「🏠 创建房间」的前缀 */
  const LEAD_EMOJI = /^((?:[\p{Extended_Pictographic}\uFE0F\u200D]+\s*)+)/u;

  /**
   * 查词，三级宽松匹配（都是**安全**的：只会跨过空白与"开头图标"这类排版差异，
   * 不会把另一句话当成同一句）。
   *
   * 1. 整段精确匹配；
   * 2. 去掉全部空白再匹配（`天锻将棋 道场` ↔ `天锻将棋道场`）；
   * 3. 前缀 emoji **原样保留**、其余部分再匹配（`🏠 创建房间` → `🏠 ` + Create a room）。
   *
   * 有了第 2、3 条，词典里就不必为「带 emoji 的同一个词」再抄一遍，
   * 否则每加一个图标都要多维护一条，迟早漏。
   */
  function lookup(l, s) {
    const d = DICT[l];
    if (!d) return undefined;
    if (Object.prototype.hasOwnProperty.call(d, s)) return d[s];
    const idx = indexOf(l);
    const ns = s.replace(/\s+/g, '');
    if (idx.has(ns)) return idx.get(ns);
    const m = LEAD_EMOJI.exec(s);
    if (m) {
      const rest = s.slice(m[0].length);
      if (Object.prototype.hasOwnProperty.call(d, rest)) return m[0] + d[rest];
      const rn = rest.replace(/\s+/g, '');
      if (idx.has(rn)) return m[0] + idx.get(rn);
    }
    return undefined;
  }

  function subst(text, vars) {
    if (!vars) return text;
    return String(text).replace(/\{(\w+)\}/g, (m, k) => (vars[k] == null ? m : String(vars[k])));
  }

  /**
   * 取译文。
   * @param {string} text 中文原文（找不到译文时**原样返回**——宁可显示中文，也不要显示 key）
   * @param {object} [vars] `{n}` 变量
   */
  function t(text, vars) {
    if (text == null) return text;
    const s = String(text);
    if (locale === 'zh-CN') return subst(s, vars);
    const hit = lookup(locale, s);
    return subst(hit === undefined ? s : hit, vars);
  }

  /**
   * 算出某节点应显示的内容：用**原文**的首尾空白包住译文（缩进/换行是排版的一部分，不能吃掉）。
   *
   * ⚠️⚠️ 入参只有「**固定不变的原文**」与译文，**故意不接收"节点当前的内容"**。
   *
   * 2026-09-20 事故（用户报"反复切语言直接卡死浏览器"）：原实现是
   * `next = 当前内容的首部空白 + 译文 + 当前内容的尾部空白`，
   * 于是**译文自身首尾带空白**时（本仓库真出现过 3 条：`' — sign up…'`、`'Viewing profile: '`、
   * `'　— 指したい…'`），每写一次就多出一层空白：
   *   写入 → MutationObserver(characterData) → translateNode → 再写入 → …… **无限微任务循环**，
   * 主线程被彻底占满（浏览器卡死），文本还会无限膨胀。
   *
   * 只依赖原文 ⇒ 结果是个**常数** ⇒ 写完一次后 `node.textContent === next` 恒成立 ⇒
   * 循环在**结构上不可能**发生（不靠"词典里别写脏数据"来保证）。
   */
  function nodeContent(raw, translated) {
    const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(raw);
    return m ? m[1] + translated + m[3] : translated;
  }

  function translateNode(node) {
    const hasSrc = srcOf.has(node);
    const raw = hasSrc ? srcOf.get(node) : node.textContent;
    if (!raw || !raw.trim()) return;
    if (!hasSrc) srcOf.set(node, raw);
    const next = nodeContent(raw, t(raw.trim()));
    if (node.textContent !== next) { // 相同则不写，避免触发观察器空转
      node.textContent = next;
      noteWrite();
    }
  }

  // ==================================================================
  // 写入风暴熔断（安全网）
  //
  // 上面"结论只依赖原文"已经从**结构上**堵住了自激，这里再兜一层：
  // 万一将来又冒出某种自激（新代码、新页面、新的动态渲染方式），
  // 宁可**停用自动翻译**（界面退回中文），也绝不允许把浏览器卡死。
  //
  // ⚠️ 只统计**观察器回调里**产生的写入：`setLocale()` 主动全量重扫时
  // 大页面本来就会写上万次，那是正常的，不能算风暴。
  // ==================================================================
  const WRITES_PER_SECOND_LIMIT = 5000;
  let writeWindowStart = 0;
  let writesInWindow = 0;
  let inObserver = false;
  let observerTripped = false;
  let totalWrites = 0;

  function noteWrite() {
    totalWrites++;
    if (!inObserver || observerTripped) return; // 主动重扫不算，已熔断不再统计
    const now = Date.now();
    if (now - writeWindowStart > 1000) { writeWindowStart = now; writesInWindow = 0; }
    writesInWindow++;
    if (writesInWindow > WRITES_PER_SECOND_LIMIT) {
      observerTripped = true;
      if (observer) { try { observer.disconnect(); } catch (_) { /* 忽略 */ } observer = null; }
      console.warn('[i18n] 检测到 DOM 写入风暴，已停用自动翻译以免卡死页面'
        + '（界面会退回中文；重新加载页面即可恢复。如需手动重扫：I18N.apply(document.body)）');
    }
  }

  const ATTRS = ['placeholder', 'title', 'aria-label'];

  // ⚠️ 2026-10-12 P1（第二轮审查 §2.4）：属性翻译同样要记**原文**。
  // 此前只有文本节点有 srcOf，属性被翻成英文后就成为新的「原文」——切回中文不还原
  //（apply 对 zh-CN 直接 return）、en→ja 时查不到译文永远停在英文。
  const attrSrcOf = new WeakMap(); // el → { attr: 原文 }

  function translateEl(el) {
    for (const a of ATTRS) {
      if (!el.hasAttribute || !el.hasAttribute(a)) continue;
      const raw = el.getAttribute(a);
      if (!raw || !raw.trim()) continue;
      if (!attrSrcOf.has(el)) attrSrcOf.set(el, {});
      const src = attrSrcOf.get(el);
      if (!(a in src)) src[a] = raw;          // 只记一次原文（之后 raw 可能已是译文）
      const out = t(src[a].trim());           // 永远从原文翻译（en→ja 才不会把英文当源）
      if (out !== raw) el.setAttribute(a, out);
    }
  }

  /** 扫描一棵子树（静态页面加载时、或切换语言时、或 JS 渲染出新内容后） */
  function apply(root) {
    if (locale === 'zh-CN') return; // 中文：不需要做任何事（默认语言零开销）
    const node = root || document.body;
    if (!node) return;
    if (node.nodeType === 3) { translateNode(node); return; }
    if (node.nodeType === 1) translateEl(node);
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    while (walker.nextNode()) {
      const n = walker.currentNode;
      if (n.nodeType === 3) {
        // 跳过 style/script 里的文本
        const p = n.parentNode;
        if (p && (p.nodeName === 'SCRIPT' || p.nodeName === 'STYLE')) continue;
        translateNode(n);
      } else {
        translateEl(n);
      }
    }
  }

  /** 切换语言：把已翻译的节点按原文重扫一遍，并通知页面重渲染动态文案 */
  function setLocale(id) {
    if (!LOCALES.some((l) => l.id === id)) return false;
    locale = id;
    try { localStorage.setItem(key, id); } catch (_) {}
    // ⚠️ 直接写 locale id（'zh-CN' / 'en' / 'ja' 本身就是合法的 BCP-47）；
    // 别写成"非 en 就当 zh-CN"——加了日语之后那样会把 ja 标成 zh-CN。
    if (document.documentElement) document.documentElement.lang = id;
    // 先把已有节点**还原成原文**再扫描：否则英文会被当成"原文"再查一次表
    // （守卫 DOM 能力：单元测试里没有 document.querySelectorAll，不该因此抛错）
    if (document.querySelectorAll) {
      document.querySelectorAll('*').forEach((el) => {
        if (el.childNodes) {
          el.childNodes.forEach((n) => {
            if (n.nodeType === 3 && srcOf.has(n)) n.textContent = srcOf.get(n);
          });
        }
        // ⚠️ 2026-10-12 P1（第二轮审查 §2.4）：属性（placeholder/title/aria-label）同样还原，
        // 否则切回中文时它们停留在英文，en→ja 也永远不翻。
        if (attrSrcOf.has(el)) {
          const src = attrSrcOf.get(el);
          for (const a of Object.keys(src)) el.setAttribute(a, src[a]);
        }
      });
    }
    apply(document.body);
    startObserver();
    // 导航由 JS 渲染（不在静态 HTML 里），语言一变得主动更新一次。
    // ⚠️ 只更新**文字**、绝不重建元素：重建会换掉用户正在点的语言按钮，
    // 连点时会丢 click → 看起来像卡死（见 nav.js 的 `applyLocale` 注释）。
    if (window.NAV && window.NAV.applyLocale) { try { window.NAV.applyLocale(); } catch (_) {} }
    return true;
  }

  function current() {
    return LOCALES.find((l) => l.id === locale) || LOCALES[0];
  }

  /** 轮换到下一种语言（导航栏那个小按钮用） */
  function cycle() {
    const i = LOCALES.findIndex((l) => l.id === locale);
    return setLocale(LOCALES[(i + 1) % LOCALES.length].id);
  }

  /**
   * JS 动态渲染后如果调用 `apply()` 不方便，就靠观察器兜住。
   * ⚠️ 只在非中文时启用——中文用户的默认路径上不该多一个全局观察器。
   */
  function startObserver() {
    // ⚠️ `observerTripped` 之后**不再自动重挂**：能触发一次风暴的东西会一直触发，
    // 自动重挂等于"熔断器自己复位"，会把浏览器再卡死一次。
    if (observerTripped || observer || locale === 'zh-CN' || typeof MutationObserver !== 'function') return;
    observer = new MutationObserver((records) => {
      if (observerTripped) return;
      inObserver = true;
      try {
        for (const r of records) {
          if (r.type === 'characterData') { translateNode(r.target); continue; }
          r.addedNodes.forEach((n) => {
            if (n.nodeType === 1 || n.nodeType === 3) apply(n);
          });
        }
      } finally { inObserver = false; }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  /**
   * 按**当前语言**格式化日期 / 时间。
   *
   * ⚠️ 各页面原先到处写死 `toLocaleString('zh-CN')`（2026-09-20 修）：语言切到英/日文后
   * **日期还是中文格式**，界面一眼就能看出"翻了一半"。语言是全局开关，日期格式得跟着走。
   *
   * - `fmtDate(ts, opts)` 只出年月日（`toLocaleDateString`）
   * - `fmt(ts, opts)` 出年月日 + 时分秒（`toLocaleString`）
   * - 第二参数原样透传（如 `{ month: '2-digit', ... }`）；空值/非法日期返回 `''`
   *   （调用方可以 `I18N.fmt(ts) || '—'` 自己决定占位符）
   */
  function fmt(ts, opts) {
    const d = new Date(ts);
    if (!ts || isNaN(d.getTime())) return '';
    try { return d.toLocaleString(locale, opts); } catch (_) { return d.toLocaleString('zh-CN', opts); }
  }

  function fmtDate(ts, opts) {
    const d = new Date(ts);
    if (!ts || isNaN(d.getTime())) return '';
    try { return d.toLocaleDateString(locale, opts); } catch (_) { return d.toLocaleDateString('zh-CN', opts); }
  }

  function init() {
    if (document.documentElement) document.documentElement.lang = locale;
    apply(document.body);
    startObserver();
  }

  window.I18N = {
    LOCALES,
    t,
    apply,
    setLocale,
    cycle,
    current,
    fmt,
    fmtDate,
    init,
    /** 仅供测试与工具：词典本体 + 查词函数（`scripts/i18n-report.js` 用它算覆盖率） */
    _dict: DICT,
    _lookup: lookup,
    /** 仅供测试：合成规则。「翻译必须收敛」这条不变量由它保证（人工自查，暂无自动化用例） */
    _nodeContent: nodeContent,
    /** 仅供测试：写入计数 + 熔断状态 */
    _stats: () => ({ writes: totalWrites, tripped: observerTripped }),
  };
  window.t = t; // JS 里直接 `t('...')`（与其它全局工具一致，本项目无模块系统）

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
