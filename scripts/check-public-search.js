const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const appSource = fs.readFileSync(path.resolve(__dirname, '../assets/app.js'), 'utf8');
const start = appSource.indexOf('function normalizeSearchText');
const end = appSource.indexOf('\nfunction libraryStories', start);
assert.ok(start >= 0 && end > start, 'Public search helpers must stay available');

const context = {
  sourceDomain(story) {
    try { return new URL(story.linkstory).hostname.replace(/^www\./, '').toLowerCase(); }
    catch { return 'Không rõ nguồn'; }
  },
};
vm.createContext(context);
vm.runInContext(`${appSource.slice(start, end)}\nthis.search = { normalizeSearchText, storySearchScore };`, context);

const story = {
  id: 205,
  title: 'Người Xem Ta Hạt Sao ?',
  note: 'Một truyện được cộng đồng đề xuất.',
  version: 'Convert',
  linkstory: 'https://wikicv.org/truyen/nguoi-xem-ta-hat-sao-YtjHnFS4CEUHI6QF',
};

assert.equal(context.search.normalizeSearchText('Người Xem Ta Hạt Sao?'), 'nguoi xem ta hat sao');
assert.ok(context.search.storySearchScore(story, 'nguoi xem ta hat sao') > 0, 'Search must ignore Vietnamese accents');
assert.ok(context.search.storySearchScore(story, 'người hỉ') > 0, 'Search must tolerate a short mistyped token');
assert.ok(context.search.storySearchScore(story, story.linkstory) > 0, 'Search must match a full source URL');
assert.ok(context.search.storySearchScore(story, 'YtjHnFS4CEUHI6QF') > 0, 'Search must match a source URL slug');
assert.equal(context.search.storySearchScore(story, 'hoan toan khong lien quan'), 0, 'Unrelated stories must stay filtered out');

console.log('Public search check passed (accents, typo and source URL).');
