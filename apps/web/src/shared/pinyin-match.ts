/**
 * Zero-dependency Chinese pinyin / initials / mixed matching.
 * Covers the workbench vocabulary plus common conversational Chinese.
 */
const RAW_PINYIN = `
的:de 一:yi 是:shi 不:bu 了:le 在:zai 有:you 和:he 人:ren 这:zhe 中:zhong 大:da 为:wei 上:shang 个:ge 国:guo 我:wo 以:yi 要:yao 他:ta 时:shi 来:lai 用:yong 们:men 生:sheng 到:dao 作:zuo 地:di 于:yu 出:chu 就:jiu 分:fen 对:dui 成:cheng 会:hui 可:ke 主:zhu 发:fa 年:nian 动:dong 同:tong 工:gong 也:ye 能:neng 下:xia 过:guo 子:zi 说:shuo 面:mian 方:fang 后:hou 多:duo 定:ding 行:xing 学:xue 法:fa 所:suo 得:de 经:jing 之:zhi 进:jin 着:zhe 等:deng 部:bu 度:du 家:jia 电:dian 力:li 里:li 如:ru 化:hua 高:gao 自:zi 理:li 起:qi 小:xiao 物:wu 现:xian 实:shi 加:jia 量:liang 都:dou 两:liang 体:ti 制:zhi 机:ji 当:dang 使:shi 点:dian 从:cong 本:ben 去:qu 把:ba 性:xing 好:hao 应:ying 开:kai 她:ta 它:ta 合:he 还:hai 因:yin 由:you 其:qi 些:xie 然:ran 前:qian 外:wai 天:tian 四:si 日:ri 那:na 社:she 义:yi 事:shi 平:ping 形:xing 相:xiang 全:quan 表:biao 间:jian 样:yang 与:yu 关:guan 各:ge 重:zhong 新:xin 线:xian 内:nei 数:shu 正:zheng 心:xin 反:fan 你:ni 明:ming 看:kan 原:yuan 又:you 么:me 利:li 比:bi 或:huo 但:dan 质:zhi 气:qi 第:di 向:xiang 道:dao 命:ming 此:ci 变:bian 条:tiao 只:zhi 没:mei 结:jie 解:jie 问:wen 意:yi 建:jian 月:yue 公:gong 无:wu 系:xi 很:hen 情:qing 最:zui 立:li 代:dai 想:xiang 已:yi 通:tong 并:bing 提:ti 直:zhi 题:ti 程:cheng 展:zhan 果:guo 料:liao 象:xiang 员:yuan 位:wei 入:ru 常:chang 文:wen 总:zong 次:ci 品:pin 式:shi 活:huo 设:she 及:ji 管:guan 特:te 件:jian 长:chang 求:qiu 老:lao 头:tou 基:ji 资:zi 边:bian 流:liu 路:lu 级:ji 少:shao 图:tu 统:tong 接:jie 知:zhi 较:jiao 将:jiang 组:zu 见:jian 计:ji 别:bie 手:shou 角:jiao 期:qi 根:gen 论:lun 运:yun 指:zhi 几:ji 区:qu 强:qiang 放:fang 决:jue 西:xi 被:bei 做:zuo 必:bi 先:xian 回:hui 则:ze 任:ren 取:qu 据:ju 处:chu 队:dui 给:gei 色:se 光:guang 门:men 即:ji 保:bao 治:zhi 北:bei 造:zao 规:gui 热:re 领:ling 海:hai 口:kou 东:dong 导:dao 器:qi 压:ya 志:zhi 世:shi 金:jin 增:zeng 争:zheng 济:ji 阶:jie 思:si 术:shu 极:ji 交:jiao 受:shou 联:lian 认:ren 共:gong 权:quan 收:shou 证:zheng 改:gai 清:qing 美:mei 再:zai 采:cai 转:zhuan 更:geng 单:dan 风:feng 切:qie 打:da 白:bai 教:jiao 速:su 花:hua 带:dai 安:an 场:chang 身:shen 车:che 例:li 真:zhen 务:wu 具:ju 每:mei 目:mu 至:zhi 达:da 走:zou 积:ji 示:shi 议:yi 声:sheng 报:bao 完:wan 类:lei 离:li 华:hua 名:ming 确:que 才:cai 科:ke 信:xin 节:jie 话:hua 整:zheng 空:kong 元:yuan 今:jin 集:ji 温:wen 传:chuan 许:xu 步:bu 群:qun 广:guang 石:shi 记:ji 需:xu 段:duan 研:yan 界:jie 拉:la 林:lin 叫:jiao 且:qie 究:jiu 观:guan 越:yue 织:zhi 装:zhuang 影:ying 算:suan 低:di 持:chi 音:yin 众:zhong 书:shu 布:bu 复:fu 容:rong 儿:er 须:xu 际:ji 商:shang 非:fei 验:yan 连:lian 断:duan 深:shen 难:nan 近:jin 千:qian 周:zhou 委:wei 素:su 技:ji 备:bei 半:ban 办:ban 青:qing 省:sheng 列:lie 习:xi 响:xiang 约:yue 支:zhi 般:ban 史:shi 感:gan 劳:lao 便:bian 团:tuan 往:wang 历:li 市:shi 克:ke 何:he 除:chu 消:xiao 构:gou 府:fu 称:cheng 太:tai 准:zhun 精:jing 值:zhi 号:hao 率:lv 族:zu 维:wei 划:hua 选:xuan 标:biao 写:xie 存:cun 候:hou 毛:mao 亲:qin 快:kuai 效:xiao 院:yuan 查:cha 型:xing 眼:yan 王:wang 按:an 格:ge 养:yang 易:yi 置:zhi 派:pai 层:ceng 片:pian 始:shi 却:que 专:zhuan 状:zhuang 识:shi 适:shi 属:shu 圆:yuan 包:bao 火:huo 住:zhu 调:diao 满:man 县:xian 局:ju 照:zhao 参:can 红:hong 细:xi 引:yin 听:ting 该:gai 价:jia 严:yan 模:mo 终:zhong 端:duan 项:xiang 智:zhi 库:ku 支:zhi 总:zong 搜:sou 索:suo 享:xiang 设:she 置:zhi 远:yuan 换:huan 闭:bi 删:shan 辑:ji 归:gui 档:dang 顶:ding 未:wei 读:du 停:ting 止:zhi 钮:niu 链:lian 追:zhui 送:song 插:cha 缩:suo 左:zuo 右:you 宽:kuan 侧:ce 栏:lan 抽:chou 屉:ti 择:ze 浏:liu 览:lan 访:fang 录:lu 屑:xie 执:zhi 批:pi 推:tui 退:tui 返:fan 捞:lao 池:chi 独:du 审:shen 测:ce 忆:yi 望:wang 曲:qu 费:fei 排:pai 错:cuo 误:wu 警:jing 告:gao 详:xiang 浅:qian 随:sui 幅:fu 器:qi 默:mo 隐:yin 藏:cang 添:tian 移:yi 视:shi 源:yuan 码:ma 息:xi 附:fu 语:yu 音:yin 旁:pang 账:zhang 游:you 助:zhu 令:ling 捷:jie 键:jian 净:jing 室:shi 构:gou 粘:zhan 贴:tie 暂:zan 私:si 阅:yue 检:jian 撤:che 销:xiao 选:xuan 轮:lun 摘:zhai 要:yao 眉:mei 微:wei 卡:ka 拖:tuo 拽:zhuai 尺:chi 寸:cun 折:zhe 叠:die 输:shu 入:ru 轨:gui 迹:ji 泳:yong 轴:zhou 跳:tiao 秒:miao 失:shi 败:bai 词:ci 浮:fu 追:zhui 编:bian 重:chong 叉:cha 底:di 割:ge 找:zhao 刻:ke 钉:ding 览:lan 续:xu 力:li 户:hu 缝:feng 跑:pao 飞:fei 备:bei 配:pei 扫:sao 维:wei 观:guan 宽:kuan 准:zhun 幅:fu 夹:jia 父:fu 聊:liao 天:tian 工:gong 通:tong 知:zhi 板:ban 机:ji 密:mi 启:qi 刷:shua 生:sheng 待:dai 确:que 状:zhuang 态:tai 列:lie 试:shi 载:zai 请:qing 内:nei 服:fu 器:qi 冲:chong 突:tu 问:wen 禁:jin 效:xiao 参:can 数:shu 缺:que 少:shao 式:shi 格:ge 限:xian 超:chao 支:zhi 持:chi 停:ting 断:duan 处:chu 理:li 运:yun 中:zhong 取:qu 消:xiao 归:gui 档:dang 置:zhi 顶:ding 读:du 简:jian 繁:fan 体:ti 历:li 史:shi 索:suo 引:yin 嵌:qian 入:ru 终:zhong 端:duan 抽:chou 屉:ti 高:gao 度:du 拖:tuo 拽:zhuai 记:ji 忆:yi 尺:chi 寸:cun 自:zi 动:dong 换:huan 行:xing 复:fu 制:zhi 关:guan 闭:bi 主:zhu 题:ti 浅:qian 色:se 深:shen 色:se 跟:gen 随:sui 系:xi 统:tong 外:wai 观:guan 阅:yue 读:du 宽:kuan 度:du 标:biao 准:zhun 宽:kuan 幅:fu 全:quan 宽:kuan 高:gao 宽:kuan 低:di 窄:zhai 拖:tuo 拽:zhuai 记:ji 忆:yi 尺:chi 寸:cun 折:zhe 叠:die 展:zhan 开:kai 收:shou 起:qi 保:bao 活:huo 后:hou 台:shi 运:yun 行:xing 终:zhong 端:duan 多:duo 标:biao 签:qian 页:ye 新:xin 增:zeng 关:guan 闭:bi 杀:sha 进:jin 程:cheng 组:zu 清:qing 理:li 框:kuang 选:xuan 引:yin 用:yong 到:dao 对:dui 话:hua 东:dong 西:xi 南:nan 北:bei 中:zhong 左:zuo 右:you 上:shang 下:xia 前:qian 后:hou 内:nei 外:wai 里:li 跨:kua
`;

const PINYIN_MAP = new Map<string, string>();
for (const token of RAW_PINYIN.split(/\s+/)) {
  const separator = token.indexOf(':');
  if (separator <= 0 || separator >= token.length - 1) continue;
  PINYIN_MAP.set(token.slice(0, separator), token.slice(separator + 1));
}

function isAsciiAlphanumeric(char: string): boolean {
  return /^[a-z0-9]$/i.test(char);
}

function charPinyin(char: string): string | null {
  if (/[\u3400-\u9fff]/.test(char)) {
    return PINYIN_MAP.get(char) ?? null;
  }
  return isAsciiAlphanumeric(char) ? char.toLowerCase() : null;
}

export function toPinyinFull(text: string): string {
  let out = '';
  for (const char of text) {
    const py = charPinyin(char);
    out += py ?? char.toLowerCase();
  }
  return out;
}

export function toPinyinInitials(text: string): string {
  let out = '';
  for (const char of text) {
    const py = charPinyin(char);
    if (py === null) {
      out += char.toLowerCase();
    } else {
      out += py[0] ?? '';
    }
  }
  return out;
}

function tokenMatches(text: string, token: string): boolean {
  if (token.length === 0) return true;
  const literal = text.toLowerCase();
  if (literal.includes(token)) return true;
  const compact = text.replace(/[^\p{L}\p{N}]+/gu, '');
  const full = toPinyinFull(compact);
  if (full.includes(token)) return true;
  const initials = toPinyinInitials(compact);
  if (initials.includes(token)) return true;
  return false;
}

/**
 * Matches literal Chinese, full pinyin, initials, or mixed Chinese/ASCII substrings.
 * Whitespace-separated query tokens are AND-combined.
 */
export function matchPinyin(text: string, query: string): boolean {
  if (typeof text !== 'string') return false;
  const normalizedQuery = String(query ?? '').trim().toLowerCase();
  if (normalizedQuery.length === 0) return true;
  const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
  return tokens.every((token) => tokenMatches(text, token));
}

export const pinyinMatch = matchPinyin;

export function filterByPinyin<T>(
  items: readonly T[],
  query: string,
  getText: (item: T) => string
): T[] {
  if (query.trim().length === 0) return [...items];
  return items.filter((item) => matchPinyin(getText(item), query));
}
