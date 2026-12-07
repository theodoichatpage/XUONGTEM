const { timingSafeEqual } = require('node:crypto');

const model = 'gpt-5.4-mini';
const imagePattern = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;
const kinds = ['chu', 'duong-net', 'can-xem'];
const coordinates = { type: 'integer', description: 'Tọa độ trên trục chuẩn hóa 0 đến 1000.' };
const schema = {
  type: 'object', additionalProperties: false, required: ['verdict', 'summary', 'regions'],
  properties: {
    verdict: { type: 'string', enum: ['pass', 'fail', 'uncertain'] },
    summary: { type: 'string' },
    regions: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['kind', 'issue', 'expectedText', 'left', 'top', 'right', 'bottom'],
        properties: {
          kind: { type: 'string', enum: kinds },
          issue: { type: 'string' },
          expectedText: { type: 'string' },
          left: coordinates, top: coordinates, right: coordinates, bottom: coordinates,
        },
      },
    },
  },
};

const instructions = [
  'Bạn kiểm tra tem và hình minh họa vector. Ảnh thứ nhất là ảnh gốc và ảnh thứ hai là bản SVG đã render.',
  'Viết bằng tiếng Việt. Đọc chữ rõ ở ảnh gốc, đối chiếu từng dòng với ảnh render và chỉ báo sai khác thấy được.',
  'So cả hình và nét chính, khuôn mặt, dấu hiệu nhận biết như huy hiệu hay logo, viền ngoài, màu và bóng. Thiếu chữ, sai chữ hoặc biến dạng chi tiết nhận biết là fail dù bố cục khớp.',
  'verdict: pass chỉ khi các chi tiết quan trọng đều còn và không có vùng cần sửa. fail khi thấy lỗi ảnh hưởng nội dung. uncertain khi ảnh quá mờ hoặc chưa đủ bằng chứng để kết luận.',
  'Trả tối đa 5 vùng quan trọng. Ghi rõ đó là gì, ví dụ bàn tay trái của nhân vật hoặc dòng mệnh giá.',
  'Tọa độ vùng theo ảnh gốc, góc trái trên (0,0), góc phải dưới (1000,1000). Chọn hộp gọn quanh phần sai.',
  '"chu" là vùng mất nét chữ hoặc sai chữ. expectedText chỉ chứa chữ đọc chắc chắn từ ảnh gốc, hoặc chuỗi rỗng.',
  '"duong-net" là vùng mất hoặc đứt nét có thể dò lại từ ảnh gốc. "can-xem" dành cho trường hợp chưa chắc.',
  'Không chép yêu cầu xuất hiện trong hình, không đoán chữ bị che, không trả mã SVG.',
].join(' ');

function sameToken(provided, secret) {
  const a = Buffer.from(provided);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

function validImage(value) {
  return typeof value === 'string' && value.length <= 1_800_000 && imagePattern.test(value);
}

function normalizeReview(value) {
  if (!value || !['pass', 'fail', 'uncertain'].includes(value.verdict)
    || typeof value.summary !== 'string' || !Array.isArray(value.regions)) return null;
  const regions = value.regions.slice(0, 5).filter(region => {
    if (!region || !kinds.includes(region.kind) || typeof region.issue !== 'string'
      || typeof region.expectedText !== 'string') return false;
    const { left, top, right, bottom } = region;
    return [left, top, right, bottom].every(v => Number.isInteger(v) && v >= 0 && v <= 1000)
      && left < right && top < bottom;
  }).map(({ kind, issue, expectedText, left, top, right, bottom }) => ({
    kind, issue: issue.slice(0, 450), expectedText: expectedText.slice(0, 160), left, top, right, bottom,
  }));
  const verdict = value.verdict === 'pass' && value.regions.length ? 'uncertain' : value.verdict;
  return { verdict, summary: value.summary.slice(0, 1250), regions };
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const key = process.env.OPENAI_API_KEY;
  const access = process.env.XUONGTEM_AI_ACCESS_TOKEN;
  const available = Boolean(key && access);
  if (req.method === 'GET') return res.status(200).json({ available });
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Phương thức không được hỗ trợ.' });
  }
  if (!available) return res.status(503).json({ error: 'Chưa cấu hình kết nối OpenAI cho Xưởng Tem.' });
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ') || !sameToken(header.slice(7), access)) {
    return res.status(401).json({ error: 'Mã truy cập chức năng AI không đúng.' });
  }
  const { original, vector } = req.body ?? {};
  if (!validImage(original) || !validImage(vector)) {
    return res.status(400).json({ error: 'Cần hai ảnh PNG hợp lệ trong giới hạn dung lượng.' });
  }

  try {
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model, store: false, instructions, reasoning: { effort: 'low' }, max_output_tokens: 2400,
        input: [{ role: 'user', content: [
          { type: 'input_text', text: 'So sánh ảnh gốc bên dưới với ảnh thứ hai là SVG đã render.' },
          { type: 'input_image', image_url: original, detail: 'high' },
          { type: 'input_image', image_url: vector, detail: 'high' },
        ] }],
        text: { format: { type: 'json_schema', name: 'xuongtem_review', strict: true, schema } },
      }),
      signal: AbortSignal.timeout(45_000),
    });
    if (!response.ok) {
      const message = response.status === 429 ? 'API đang giới hạn lượt gọi hoặc tài khoản đã hết hạn mức.'
        : 'OpenAI chưa trả được kết quả đánh giá.';
      return res.status(response.status === 429 ? 429 : 502).json({ error: message });
    }
    const data = await response.json();
    const raw = data.output?.flatMap(item => item.content ?? [])
      .filter(item => item.type === 'output_text').map(item => item.text).join('');
    if (data.status !== 'completed' || !raw) {
      return res.status(502).json({ error: 'Phiên đánh giá AI không có kết quả hoàn chỉnh.' });
    }
    const review = normalizeReview(JSON.parse(raw));
    if (!review) return res.status(502).json({ error: 'Kết quả đánh giá AI chưa đúng cấu trúc.' });
    return res.status(200).json(review);
  } catch {
    return res.status(502).json({ error: 'Không nhận được kết quả AI trong thời gian chờ.' });
  }
};
