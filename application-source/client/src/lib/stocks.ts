export const STOCK_CODES: Record<string, string> = {
  "마더스제약": "",
  "다비오": "",
  "에이엔에이치스트럭쳐": "0111R0",
  "채비": "0011T0", "두나무": "0020T0", "무신사": "0021T0", "제이비케이랩": "0030T0",
  "야놀자": "0040T0", "에너진": "0050T0", "넷마블에프앤씨": "0060T0", "오아시스": "0070T0",
  "빗썸": "0080T0", "컬리": "0090T0", "케이솔루션": "0100T0", "비바리퍼블리카": "0110T0",
  "에이치디현대삼호": "0120T0", "스트라드비전": "0130T0", "아스트로젠": "0140T0",
  "케이피항공산업": "0150T0", "덕산넵코어스": "0160T0", "한국증권금융": "0170T0",
  "레메디": "0180T0", "레몬헬스케어": "365660", "노바셀테크놀로지": "0200T0",
  "마키나락스": "477850", "현대엔지니어링": "0220T0", "리딩투자증권": "0230T0",
  "재영텍": "0240T0", "와이즈플래닛컴퍼니": "0250T0", "크리에이츠": "0260T0",
  "인텔리빅스": "0270T0", "스카이랩스": "0280T0", "파워큐브세미": "0290T0",
  "넥스트젠바이오사이언스": "0300T0", "빅웨이브로보틱스": "0035S0", "메타넷엑스": "0320T0",
  "현대오일뱅크": "0330T0", "교보생명보험": "0340T0", "카카오모빌리티": "0350T0",
  "에코크레이션": "0360T0", "에이엠에스티": "0370T0", "뱅크샐러드": "0380T0",
  "칸에스티엔": "0390T0", "인투코어테크놀로지": "0400T0", "에스엘엘중앙": "0410T0",
  "이피캠텍": "0420T0", "카나프테라퓨틱스": "0430T0", "오톰": "0440T0",
  "이브이알스튜디오": "0450T0", "에스엠랩": "0460T0", "에임드바이오": "0470T0",
  "토스": "0480T0", "크래프톤": "0490T0", "넥슨게임즈": "0500T0",
  "씨제이올리브영": "0510T0", "우아한형제들": "0520T0", "여기어때컴퍼니": "0530T0",
  "비나우": "0540T0", "럭스로보": "0550T0", "직방": "0560T0", "쏘카": "0570T0",
  "코스모로보틱스": "0580T0", "당근마켓": "0590T0", "클래스101": "0600T0",
  "원스토어": "0610T0", "리디": "0620T0", "버킷플레이스": "0630T0",
  "피스피스스튜디오": "A0117P0", "매드업": "0650T0",
  "덕양에너젠": "0001A0",
  "기도산업": "282620",
  "니어스랩": "417030",
  "브릴스": "BRILS",
  "엘리스그룹": "0158S0",
  "유캐스트": "",
};

export const ALL_SEARCH_STOCKS = Object.entries(STOCK_CODES).map(([name, code]) => ({ name, code }));

export type AdditionalSearchStock = { stockName: string };
export type SearchStock = { name: string; code: string };

// The English brand is a search alias, not an unverified exchange/ticker code.
const STOCK_SEARCH_ALIASES: Record<string, readonly string[]> = {
  "마더스제약": ["MOTHERS", "MOTHERS PHARM"],
  "다비오": ["DABEEO"],
  "에이엔에이치스트럭쳐": ["ANH", "ANH Structure"],
  "유캐스트": ["EUCAST"],
};

const HANGUL_INITIALS = [
  "ㄱ", "ㄲ", "ㄴ", "ㄷ", "ㄸ", "ㄹ", "ㅁ", "ㅂ", "ㅃ", "ㅅ",
  "ㅆ", "ㅇ", "ㅈ", "ㅉ", "ㅊ", "ㅋ", "ㅌ", "ㅍ", "ㅎ",
];
const MODERN_INITIAL_JAMO = [
  "ᄀ", "ᄁ", "ᄂ", "ᄃ", "ᄄ", "ᄅ", "ᄆ", "ᄇ", "ᄈ", "ᄉ",
  "ᄊ", "ᄋ", "ᄌ", "ᄍ", "ᄎ", "ᄏ", "ᄐ", "ᄑ", "ᄒ",
];
const INITIAL_JAMO_TO_COMPATIBILITY = new Map<string, string>(
  MODERN_INITIAL_JAMO.map((jamo, index): [string, string] => [jamo, HANGUL_INITIALS[index] ?? ""]),
);

function normalizeSearchText(value: string) {
  return value.normalize("NFC").toLowerCase().replace(/\s+/g, "");
}

function getHangulInitials(value: string) {
  return Array.from(value, character => {
    const code = character.charCodeAt(0);
    if (code >= 0xac00 && code <= 0xd7a3) {
      return HANGUL_INITIALS[Math.floor((code - 0xac00) / 588)];
    }
    return character;
  }).join("");
}

export function searchStocks(
  query: string,
  additionalStocks: readonly AdditionalSearchStock[] = [],
): SearchStock[] {
  const q = normalizeSearchText(query);
  if (!q) return [];

  const initialQuery = Array.from(q, character => INITIAL_JAMO_TO_COMPATIBILITY.get(character) ?? character).join("");
  const isInitialQuery = Array.from(q).every(character =>
    HANGUL_INITIALS.includes(character) || INITIAL_JAMO_TO_COMPATIBILITY.has(character)
  );

  const stocksByName = new Map<string, SearchStock>();
  for (const stock of ALL_SEARCH_STOCKS) {
    stocksByName.set(normalizeSearchText(stock.name), stock);
  }
  for (const stock of additionalStocks) {
    const name = stock.stockName.trim();
    const normalizedName = normalizeSearchText(name);
    if (name && !stocksByName.has(normalizedName)) {
      stocksByName.set(normalizedName, { name, code: "" });
    }
  }

  return Array.from(stocksByName.values()).filter(stock => {
    const name = normalizeSearchText(stock.name);
    const code = normalizeSearchText(stock.code);
    return name.includes(q)
      || code.includes(q)
      || STOCK_SEARCH_ALIASES[stock.name]?.some(alias => normalizeSearchText(alias).includes(q))
      || (isInitialQuery && getHangulInitials(name).includes(initialQuery));
  });
}
