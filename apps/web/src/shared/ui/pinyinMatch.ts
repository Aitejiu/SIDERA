/**
 * Zero-dependency Chinese pinyin matching for sidebar search, agent pickers and
 * the command palette. Only a compact table of common product/UI characters is
 * embedded; unknown Han characters still match through ordinary case-insensitive
 * substring search, so nothing becomes unsearchable.
 */

const PINYIN: Readonly<Record<string, string>> = {
  阿: 'a', 安: 'an', 按: 'an', 暗: 'an', 案: 'an',
  八: 'ba', 把: 'ba', 白: 'bai', 百: 'bai', 败: 'bai', 板: 'ban', 版: 'ban', 半: 'ban', 办: 'ban', 包: 'bao', 保: 'bao', 报: 'bao', 备: 'bei', 被: 'bei', 本: 'ben', 比: 'bi', 必: 'bi', 闭: 'bi', 边: 'bian', 变: 'bian', 标: 'biao', 表: 'biao', 别: 'bie', 并: 'bing', 播: 'bo', 补: 'bu', 不: 'bu', 部: 'bu',
  才: 'cai', 材: 'cai', 采: 'cai', 参: 'can', 仓: 'cang', 藏: 'cang', 操: 'cao', 草: 'cao', 层: 'ceng', 查: 'cha', 差: 'cha', 产: 'chan', 长: 'chang', 常: 'chang', 场: 'chang', 畅: 'chang', 超: 'chao', 车: 'che', 撤: 'che', 成: 'cheng', 程: 'cheng', 承: 'cheng', 城: 'cheng', 持: 'chi', 池: 'chi', 重: 'chong', 初: 'chu', 出: 'chu', 除: 'chu', 楚: 'chu', 处: 'chu', 触: 'chu', 传: 'chuan', 创: 'chuang', 窗: 'chuang', 垂: 'chui', 词: 'ci', 此: 'ci', 次: 'ci', 从: 'cong', 粗: 'cu', 促: 'cu', 存: 'cun', 错: 'cuo',
  答: 'da', 打: 'da', 大: 'da', 代: 'dai', 带: 'dai', 待: 'dai', 单: 'dan', 但: 'dan', 当: 'dang', 档: 'dang', 导: 'dao', 到: 'dao', 道: 'dao', 的: 'de', 得: 'de', 灯: 'deng', 等: 'deng', 低: 'di', 底: 'di', 地: 'di', 第: 'di', 点: 'dian', 电: 'dian', 调: 'diao', 定: 'ding', 丢: 'diu', 东: 'dong', 动: 'dong', 都: 'dou', 读: 'du', 独: 'du', 段: 'duan', 断: 'duan', 对: 'dui', 队: 'dui', 多: 'duo',
  额: 'e', 而: 'er', 二: 'er',
  发: 'fa', 法: 'fa', 反: 'fan', 返: 'fan', 范: 'fan', 方: 'fang', 房: 'fang', 防: 'fang', 放: 'fang', 飞: 'fei', 非: 'fei', 分: 'fen', 份: 'fen', 风: 'feng', 封: 'feng', 否: 'fou', 服: 'fu', 符: 'fu', 复: 'fu', 副: 'fu', 父: 'fu', 附: 'fu', 覆: 'fu',
  该: 'gai', 改: 'gai', 概: 'gai', 干: 'gan', 感: 'gan', 刚: 'gang', 高: 'gao', 告: 'gao', 个: 'ge', 各: 'ge', 给: 'gei', 根: 'gen', 跟: 'gen', 更: 'geng', 工: 'gong', 公: 'gong', 功: 'gong', 共: 'gong', 沟: 'gou', 构: 'gou', 估: 'gu', 古: 'gu', 固: 'gu', 故: 'gu', 关: 'guan', 观: 'guan', 管: 'guan', 惯: 'guan', 光: 'guang', 广: 'guang', 规: 'gui', 归: 'gui', 滚: 'gun', 国: 'guo', 过: 'guo',
  还: 'hai', 海: 'hai', 含: 'han', 行: 'hang', 好: 'hao', 号: 'hao', 合: 'he', 和: 'he', 核: 'he', 黑: 'hei', 很: 'hen', 横: 'heng', 红: 'hong', 后: 'hou', 候: 'hou', 呼: 'hu', 忽: 'hu', 湖: 'hu', 互: 'hu', 户: 'hu', 花: 'hua', 化: 'hua', 划: 'hua', 话: 'hua', 怀: 'huai', 环: 'huan', 换: 'huan', 回: 'hui', 会: 'hui', 绘: 'hui', 混: 'hun', 活: 'huo', 火: 'huo', 或: 'huo', 获: 'huo',
  机: 'ji', 基: 'ji', 激: 'ji', 及: 'ji', 即: 'ji', 级: 'ji', 极: 'ji', 集: 'ji', 几: 'ji', 己: 'ji', 计: 'ji', 记: 'ji', 技: 'ji', 际: 'ji', 继: 'ji', 加: 'jia', 价: 'jia', 架: 'jia', 假: 'jia', 间: 'jian', 检: 'jian', 简: 'jian', 见: 'jian', 件: 'jian', 建: 'jian', 键: 'jian', 将: 'jiang', 交: 'jiao', 脚: 'jiao', 角: 'jiao', 叫: 'jiao', 接: 'jie', 结: 'jie', 解: 'jie', 界: 'jie', 借: 'jie', 今: 'jin', 进: 'jin', 近: 'jin', 禁: 'jin', 京: 'jing', 经: 'jing', 精: 'jing', 景: 'jing', 静: 'jing', 就: 'jiu', 旧: 'jiu', 局: 'ju', 具: 'ju', 剧: 'ju', 据: 'ju', 距: 'ju', 聚: 'ju', 卷: 'juan', 决: 'jue', 绝: 'jue', 觉: 'jue',
  卡: 'ka', 开: 'kai', 看: 'kan', 抗: 'kang', 考: 'kao', 科: 'ke', 可: 'ke', 克: 'ke', 刻: 'ke', 客: 'ke', 空: 'kong', 控: 'kong', 口: 'kou', 库: 'ku', 块: 'kuai', 快: 'kuai', 宽: 'kuan', 况: 'kuang', 框: 'kuang', 扩: 'kuo',
  拉: 'la', 来: 'lai', 赖: 'lai', 蓝: 'lan', 览: 'lan', 懒: 'lan', 浪: 'lang', 老: 'lao', 乐: 'le', 类: 'lei', 冷: 'leng', 离: 'li', 里: 'li', 理: 'li', 力: 'li', 立: 'li', 例: 'li', 连: 'lian', 联: 'lian', 链: 'lian', 量: 'liang', 两: 'liang', 亮: 'liang', 列: 'lie', 临: 'lin', 灵: 'ling', 领: 'ling', 另: 'ling', 流: 'liu', 留: 'liu', 六: 'liu', 龙: 'long', 楼: 'lou', 路: 'lu', 录: 'lu', 陆: 'lu', 率: 'lv', 绿: 'lv', 略: 'lve', 论: 'lun', 落: 'luo',
  麻: 'ma', 马: 'ma', 码: 'ma', 吗: 'ma', 买: 'mai', 卖: 'mai', 满: 'man', 慢: 'man', 忙: 'mang', 猫: 'mao', 冒: 'mao', 么: 'me', 没: 'mei', 每: 'mei', 美: 'mei', 门: 'men', 们: 'men', 密: 'mi', 面: 'mian', 描: 'miao', 秒: 'miao', 明: 'ming', 名: 'ming', 命: 'ming', 模: 'mo', 默: 'mo', 某: 'mou', 目: 'mu',
  拿: 'na', 哪: 'na', 那: 'na', 内: 'nei', 能: 'neng', 你: 'ni', 年: 'nian', 粘: 'nian', 宁: 'ning', 牛: 'niu', 农: 'nong', 弄: 'nong', 女: 'nv',
  哦: 'o', 偶: 'ou',
  排: 'pai', 判: 'pan', 旁: 'pang', 跑: 'pao', 配: 'pei', 批: 'pi', 片: 'pian', 漂: 'piao', 拼: 'pin', 频: 'pin', 品: 'pin', 平: 'ping', 评: 'ping', 屏: 'ping', 破: 'po', 普: 'pu',
  七: 'qi', 其: 'qi', 奇: 'qi', 起: 'qi', 气: 'qi', 器: 'qi', 前: 'qian', 钱: 'qian', 浅: 'qian', 强: 'qiang', 桥: 'qiao', 切: 'qie', 且: 'qie', 亲: 'qin', 轻: 'qing', 清: 'qing', 情: 'qing', 请: 'qing', 穷: 'qiong', 求: 'qiu', 区: 'qu', 取: 'qu', 去: 'qu', 全: 'quan', 确: 'que', 群: 'qun',
  然: 'ran', 让: 'rang', 热: 're', 人: 'ren', 任: 'ren', 认: 'ren', 日: 'ri', 容: 'rong', 如: 'ru', 入: 'ru', 软: 'ruan', 弱: 'ruo',
  三: 'san', 色: 'se', 森: 'sen', 沙: 'sha', 山: 'shan', 删: 'shan', 上: 'shang', 少: 'shao', 设: 'she', 社: 'she', 深: 'shen', 什: 'shen', 审: 'shen', 生: 'sheng', 声: 'sheng', 省: 'sheng', 失: 'shi', 时: 'shi', 识: 'shi', 实: 'shi', 使: 'shi', 始: 'shi', 市: 'shi', 事: 'shi', 试: 'shi', 视: 'shi', 适: 'shi', 收: 'shou', 手: 'shou', 首: 'shou', 受: 'shou', 书: 'shu', 梳: 'shu', 输: 'shu', 数: 'shu', 树: 'shu', 竖: 'shu', 刷: 'shua', 双: 'shuang', 谁: 'shui', 水: 'shui', 顺: 'shun', 说: 'shuo',
  思: 'si', 私: 'si', 死: 'si', 四: 'si', 松: 'song', 搜: 'sou', 速: 'su', 素: 'su', 随: 'sui', 岁: 'sui', 缩: 'suo', 所: 'suo',
  他: 'ta', 它: 'ta', 台: 'tai', 太: 'tai', 态: 'tai', 谈: 'tan', 弹: 'tan', 探: 'tan', 堂: 'tang', 讨: 'tao', 特: 'te', 提: 'ti', 题: 'ti', 体: 'ti', 天: 'tian', 添: 'tian', 条: 'tiao', 跳: 'tiao', 贴: 'tie', 听: 'ting', 停: 'ting', 通: 'tong', 同: 'tong', 统: 'tong', 头: 'tou', 图: 'tu', 土: 'tu', 团: 'tuan', 推: 'tui', 退: 'tui', 拖: 'tuo',
  外: 'wai', 完: 'wan', 万: 'wan', 网: 'wang', 往: 'wang', 忘: 'wang', 望: 'wang', 危: 'wei', 为: 'wei', 围: 'wei', 维: 'wei', 委: 'wei', 未: 'wei', 位: 'wei', 文: 'wen', 问: 'wen', 我: 'wo', 无: 'wu', 五: 'wu', 物: 'wu', 务: 'wu', 误: 'wu',
  西: 'xi', 吸: 'xi', 希: 'xi', 系: 'xi', 细: 'xi', 下: 'xia', 先: 'xian', 显: 'xian', 现: 'xian', 线: 'xian', 限: 'xian', 相: 'xiang', 想: 'xiang', 项: 'xiang', 像: 'xiang', 向: 'xiang', 消: 'xiao', 小: 'xiao', 校: 'xiao', 效: 'xiao', 些: 'xie', 写: 'xie', 新: 'xin', 心: 'xin', 信: 'xin', 星: 'xing', 形: 'xing', 型: 'xing', 醒: 'xing', 性: 'xing', 姓: 'xing', 修: 'xiu', 需: 'xu', 许: 'xu', 序: 'xu', 续: 'xu', 选: 'xuan', 学: 'xue', 询: 'xun', 迅: 'xun',
  压: 'ya', 呀: 'ya', 严: 'yan', 言: 'yan', 研: 'yan', 眼: 'yan', 演: 'yan', 验: 'yan', 央: 'yang', 样: 'yang', 要: 'yao', 也: 'ye', 页: 'ye', 夜: 'ye', 一: 'yi', 已: 'yi', 以: 'yi', 意: 'yi', 易: 'yi', 因: 'yin', 引: 'yin', 应: 'ying', 用: 'yong', 优: 'you', 由: 'you', 有: 'you', 又: 'you', 右: 'you', 于: 'yu', 与: 'yu', 语: 'yu', 预: 'yu', 员: 'yuan', 元: 'yuan', 原: 'yuan', 源: 'yuan', 远: 'yuan', 约: 'yue', 月: 'yue', 越: 'yue', 云: 'yun', 允: 'yun', 运: 'yun',
  杂: 'za', 再: 'zai', 在: 'zai', 暂: 'zan', 赞: 'zan', 早: 'zao', 则: 'ze', 怎: 'zen', 增: 'zeng', 摘: 'zhai', 窄: 'zhai', 展: 'zhan', 占: 'zhan', 站: 'zhan', 张: 'zhang', 找: 'zhao', 照: 'zhao', 折: 'zhe', 这: 'zhe', 真: 'zhen', 整: 'zheng', 正: 'zheng', 证: 'zheng', 支: 'zhi', 知: 'zhi', 只: 'zhi', 直: 'zhi', 值: 'zhi', 执: 'zhi', 止: 'zhi', 制: 'zhi', 置: 'zhi', 中: 'zhong', 终: 'zhong', 种: 'zhong', 周: 'zhou', 主: 'zhu', 住: 'zhu', 注: 'zhu', 助: 'zhu', 专: 'zhuan', 转: 'zhuan', 装: 'zhuang', 状: 'zhuang', 准: 'zhun', 资: 'zi', 子: 'zi', 字: 'zi', 自: 'zi', 总: 'zong', 走: 'zou', 组: 'zu', 最: 'zui', 左: 'zuo', 作: 'zuo', 做: 'zuo'
};

function isHan(value: string): boolean {
  return /[\u4e00-\u9fff]/.test(value);
}

function tokenize(text: string): { syllables: string[]; allMapped: boolean } {
  const syllables: string[] = [];
  let allMapped = true;
  for (const char of text) {
    const mapped = PINYIN[char];
    if (mapped !== undefined) {
      syllables.push(mapped);
      continue;
    }
    if (isHan(char)) {
      allMapped = false;
      continue;
    }
    if (/[a-z0-9]/i.test(char)) syllables.push(char.toLowerCase());
  }
  return { syllables, allMapped };
}

/**
 * Hybrid prefix match: the query may use full pinyin for some syllables and
 * initials for others, consumed left-to-right (e.g. `riyl` for 日常对话).
 */
export function hybridMatch(syllables: readonly string[], query: string): boolean {
  const match = (index: number, offset: number): boolean => {
    if (offset >= query.length) return true;
    if (index >= syllables.length) return false;
    const syllable = syllables[index]!;
    for (let length = syllable.length; length >= 1; length -= 1) {
      if (offset + length > query.length) continue;
      if (query.slice(offset, offset + length) === syllable.slice(0, length)) {
        if (match(index + 1, offset + length)) return true;
      }
    }
    return false;
  };
  return match(0, 0);
}

/** Full pinyin, initials, hybrid prefix or ordinary substring match. */
export function matchesPinyin(text: string, query: string): boolean {
  const normalized = query.trim().toLowerCase().replace(/\s+/g, '');
  if (normalized === '') return true;
  const lower = text.toLowerCase();
  if (lower.includes(query.trim().toLowerCase())) return true;
  if (!isHan(text)) return false;
  const { syllables } = tokenize(text);
  if (syllables.length === 0) return false;
  const full = syllables.join('');
  if (full.startsWith(normalized)) return true;
  const initials = syllables.map((syllable) => syllable[0] ?? '').join('');
  if (initials.startsWith(normalized)) return true;
  return hybridMatch(syllables, normalized);
}

/** Match a query against any of the supplied fields. */
export function matchesAnyPinyin(fields: readonly (string | undefined)[], query: string): boolean {
  return fields.some((field) => field !== undefined && matchesPinyin(field, query));
}
