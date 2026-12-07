/**
 * base32768 "safe" encoding, a port of github.com/Max-Sum/base32768 as used by rclone
 * (`filename_encoding = base32768`). Each UTF-16 code unit carries 15 bits; a final
 * 7-bit chunk uses one of the four "trailing" characters.
 */
const SAFE_ALPHABET =
  "ƀɀɠʀҠԀڀڠݠހ߀ကႠᄀᄠᅀᆀᇠሀሠበዠጠᎠᏀᐠᑀᑠᒀᒠᓀᓠᔀᔠᕀᕠᖀᖠᗀᗠᘀᘠᙀᚠᛀកᠠᡀᣀᦀ᧠ᨠᯀᰀᴀ⇠⋀⍀⍠⎀⎠⏀␀─┠╀╠▀■◀◠☀☠♀♠⚀⚠⛀⛠✀✠❀➀➠⠀⠠⡀⡠⢀⢠⣀⣠⤀⤠⥀⥠⦠⨠⩀⪀⪠⫠⬀⬠⭀ⰀⲀⲠⳀⴀⵀ⺠⻀㇀㐀㐠㑀㑠㒀㒠㓀㓠㔀㔠㕀㕠㖀㖠㗀㗠㘀㘠㙀㙠㚀㚠㛀㛠㜀㜠㝀㝠㞀㞠㟀㟠㠀㠠㡀㡠㢀㢠㣀㣠㤀㤠㥀㥠㦀㦠㧀㧠㨀㨠㩀㩠㪀㪠㫀㫠㬀㬠㭀㭠㮀㮠㯀㯠㰀㰠㱀㱠㲀㲠㳀㳠㴀㴠㵀㵠㶀㶠㷀㷠㸀㸠㹀㹠㺀㺠㻀㻠㼀㼠㽀㽠㾀㾠㿀㿠䀀䀠䁀䁠䂀䂠䃀䃠䄀䄠䅀䅠䆀䆠䇀䇠䈀䈠䉀䉠䊀䊠䋀䋠䌀䌠䍀䍠䎀䎠䏀䏠䐀䐠䑀䑠䒀䒠䓀䓠䔀䔠䕀䕠䖀䖠䗀䗠䘀䘠䙀䙠䚀䚠䛀䛠䜀䜠䝀䝠䞀䞠䟀䟠䠀䠠䡀䡠䢀䢠䣀䣠䤀䤠䥀䥠䦀䦠䧀䧠䨀䨠䩀䩠䪀䪠䫀䫠䬀䬠䭀䭠䮀䮠䯀䯠䰀䰠䱀䱠䲀䲠䳀䳠䴀䴠䵀䵠䶀䷀䷠一丠乀习亀亠什仠伀传佀你侀侠俀俠倀倠偀偠傀傠僀僠儀儠兀兠冀冠净几刀删剀剠劀加勀勠匀匠區占厀厠叀叠吀吠呀呠咀咠哀哠唀唠啀啠喀喠嗀嗠嘀嘠噀噠嚀嚠囀因圀圠址坠垀垠埀埠堀堠塀塠墀墠壀壠夀夠奀奠妀妠姀姠娀娠婀婠媀媠嫀嫠嬀嬠孀孠宀宠寀寠尀尠局屠岀岠峀峠崀崠嵀嵠嶀嶠巀巠帀帠幀幠庀庠廀廠开张彀彠往徠忀忠怀怠恀恠悀悠惀惠愀愠慀慠憀憠懀懠戀戠所扠技抠拀拠挀挠捀捠掀掠揀揠搀搠摀摠撀撠擀擠攀攠敀敠斀斠旀无昀映晀晠暀暠曀曠最朠杀杠枀枠柀柠栀栠桀桠梀梠检棠椀椠楀楠榀榠槀槠樀樠橀橠檀檠櫀櫠欀欠歀歠殀殠毀毠氀氠汀池沀沠泀泠洀洠浀浠涀涠淀淠渀渠湀湠満溠滀滠漀漠潀潠澀澠激濠瀀瀠灀灠炀炠烀烠焀焠煀煠熀熠燀燠爀爠牀牠犀犠狀狠猀猠獀獠玀玠珀珠琀琠瑀瑠璀璠瓀瓠甀甠畀畠疀疠痀痠瘀瘠癀癠皀皠盀盠眀眠着睠瞀瞠矀矠砀砠础硠碀碠磀磠礀礠祀祠禀禠秀秠稀稠穀穠窀窠竀章笀笠筀筠简箠節篠簀簠籀籠粀粠糀糠紀素絀絠綀綠緀締縀縠繀繠纀纠绀绠缀缠罀罠羀羠翀翠耀耠聀聠肀肠胀胠脀脠腀腠膀膠臀臠舀舠艀艠芀芠苀苠茀茠荀荠莀莠菀菠萀萠葀葠蒀蒠蓀蓠蔀蔠蕀蕠薀薠藀藠蘀蘠虀虠蚀蚠蛀蛠蜀蜠蝀蝠螀螠蟀蟠蠀蠠血衠袀袠裀裠褀褠襀襠覀覠觀觠言訠詀詠誀誠諀諠謀謠譀譠讀讠诀诠谀谠豀豠貀負賀賠贀贠赀赠趀趠跀跠踀踠蹀蹠躀躠軀軠輀輠轀轠辀辠迀迠退造遀遠邀邠郀郠鄀鄠酀酠醀醠釀釠鈀鈠鉀鉠銀銠鋀鋠錀錠鍀鍠鎀鎠鏀鏠鐀鐠鑀鑠钀钠铀铠销锠镀镠門閠闀闠阀阠陀陠隀隠雀雠需霠靀靠鞀鞠韀韠頀頠顀顠颀颠飀飠餀餠饀饠馀馠駀駠騀騠驀驠骀骠髀髠鬀鬠魀魠鮀鮠鯀鯠鰀鰠鱀鱠鲀鲠鳀鳠鴀鴠鵀鵠鶀鶠鷀鷠鸀鸠鹀鹠麀麠黀黠鼀鼠齀齠龀龠ꀀꀠꁀꁠꂀꂠꃀꃠꄀꄠꅀꅠꆀꆠꇀꇠꈀꈠꉀꉠꊀꊠꋀꋠꌀꌠꍀꍠꎀꎠꏀꏠꐀꐠꑀꑠ꒠ꔀꔠꕀꕠꖀꖠꗀꗠꙀꚠꛀ꜀꜠ꝀꞀꡀ";

const BLOCK_BIT = 5;
const encodeA = new Uint16Array(1024);
const encodeB = new Uint16Array(4);
const decodeMap = new Uint16Array(2048).fill(0xfffd);
let splitter = 0;

{
  const all = Array.from(SAFE_ALPHABET, (c) => c.charCodeAt(0)).sort((a, b) => a - b);
  splitter = all[4];
  encodeB.set(all.slice(0, 4));
  encodeA.set(all.slice(4));
  encodeA.forEach((c, i) => (decodeMap[c >> BLOCK_BIT] = i << BLOCK_BIT));
  encodeB.forEach((c, i) => (decodeMap[c >> BLOCK_BIT] = i << BLOCK_BIT));
}

const encode15 = (src: number) => encodeA[(src & 0x7fff) >> BLOCK_BIT] | (src & 0x1f);
const encode7 = (src: number) => encodeB[(src & 0x7f) >> BLOCK_BIT] | (src & 0x1f);

export function encodeBase32768(src: Uint8Array): string {
  const out: number[] = [];
  let left = 0;
  let leftn = 0;
  let i = 0;
  while (i < src.length) {
    let chunk = (left << (15 - leftn)) & 0xffff;
    chunk |= (src[i] << (7 - leftn)) & 0xffff;
    if (leftn < 7 && src.length - i > 1) {
      chunk |= src[i + 1] >> (1 + leftn);
      left = src[i + 1] & ((1 << (1 + leftn)) - 1);
      leftn++;
      i += 2;
    } else {
      chunk |= (1 << (7 - leftn)) - 1;
      left = 0;
      leftn = 0;
      i += 1;
    }
    out.push(encode15(chunk));
  }
  if (leftn > 0) {
    left = ((left << (7 - leftn)) | ((1 << (7 - leftn)) - 1)) & 0xff;
    out.push(encode7(left));
  }
  return String.fromCharCode(...out);
}

export function decodeBase32768(s: string): Uint8Array {
  const src = s.replace(/[\r\n]/g, "");
  const dst = new Uint8Array(Math.floor((src.length * 2) / 2 * 15 / 8));
  let n = 0;
  let left = 0;
  let leftn = 0;
  for (let i = 0; i < src.length; i++) {
    const c = src.charCodeAt(i);
    const trailing = c < splitter;
    let d = decodeMap[c >> BLOCK_BIT];
    if (d === 0xfffd) throw new Error("illegal base32768 data at input byte " + i * 2);
    d |= c & 0x1f;
    if (trailing) {
      if (leftn > 0) dst[n++] = ((left << (8 - leftn)) | (d >> (leftn - 1))) & 0xff;
      return dst.slice(0, n);
    }
    if (leftn > 0) {
      dst[n++] = ((left << (8 - leftn)) | (d >> (7 + leftn))) & 0xff;
      dst[n++] = (d >> (leftn - 1)) & 0xff;
      left = d & ((1 << (leftn - 1)) - 1);
      leftn--;
    } else {
      dst[n++] = d >> 7;
      left = d & 0x7f;
      leftn = 7;
    }
  }
  return dst.slice(0, n);
}
