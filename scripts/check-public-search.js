const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const appSource = fs.readFileSync(path.resolve(__dirname, '../assets/app.js'), 'utf8');
const start = appSource.indexOf('function normalizeSearchText');
const end = appSource.indexOf('\nfunction libraryStories', start);
assert.ok(start >= 0 && end > start, 'Public search helpers must stay available');

const context = {
  URL,
  sourceDomain(story) {
    try { return new URL(story.linkstory).hostname.replace(/^www\./, '').toLowerCase(); }
    catch { return 'Không rõ nguồn'; }
  },
};
vm.createContext(context);
vm.runInContext(`${appSource.slice(start, end)}\nthis.search = { normalizeSearchText, canonicalSearchUrl, storySearchScore };`, context);

const story = {
  id: 205,
  title: 'Người Xem Ta Hạt Sao ?',
  note: 'Một truyện được cộng đồng đề xuất.',
  version: 'Convert',
  linkstory: 'https://wikicv.org/truyen/nguoi-xem-ta-hat-sao-YtjHnFS4CEUHI6QF',
};

assert.equal(context.search.normalizeSearchText('Người Xem Ta Hạt Sao?'), 'nguoi xem ta hat sao');
assert.ok(context.search.storySearchScore(story, 'nguoi xem ta hat sao') > 0, 'Search must ignore Vietnamese accents');
assert.ok(context.search.storySearchScore(story, 'người hỉ') > 0, 'Search must tolerate a short mistyped token with a strong title anchor');
assert.ok(context.search.storySearchScore(story, story.linkstory) > 0, 'Search must match a full source URL');
assert.ok(context.search.storySearchScore(story, `${story.linkstory}?utm_source=facebook#chapter`) > 0, 'Tracking parameters must not break an exact source URL match');
assert.ok(context.search.storySearchScore(story, story.linkstory.replace('https://', 'http://')) > 0, 'HTTP and HTTPS forms of the same source URL must match');
assert.ok(context.search.storySearchScore(story, 'YtjHnFS4CEUHI6QF') > 0, 'Search must match a source URL slug');
assert.equal(context.search.storySearchScore(story, 'hoan toan khong lien quan'), 0, 'Unrelated stories must stay filtered out');

const unrelatedWikiStory = {
  id: 206,
  title: 'Người chơi đều cho rằng ta là tà thần',
  note: 'Một truyện khác có cùng website nguồn.',
  version: 'Convert',
  linkstory: 'https://wikicv.org/truyen/nguoi-choi-deu-cho-rang-ta-la-ta-than-demo',
};
assert.equal(context.search.storySearchScore(unrelatedWikiStory, story.linkstory), 0, 'An exact URL must never return another story from the same domain');
assert.equal(context.search.storySearchScore(unrelatedWikiStory, 'người hỉ'), 0, 'A typo must not broaden into every title sharing one common word');

const unrelatedTitle = {
  id: 207,
  title: 'Sa Điêu Công Hắn Trọng Sinh Rồi',
  note: 'Không liên quan đến từ khóa.',
  version: 'Edit',
  linkstory: 'https://wikicv.org/truyen/sa-dieu-cong-han-trong-sinh-roi-demo',
};
assert.equal(context.search.storySearchScore(unrelatedTitle, 'cậu người'), 0, 'Fuzzy search must not show loosely related titles');

console.log('Public search check passed (accents, typo and source URL).');
