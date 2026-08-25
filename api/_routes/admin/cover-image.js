const { allowMethods, json, parseJson, safeUrl, requireSameOrigin } = require('../_lib/utils');
const { requireAdmin } = require('../_lib/auth');
const { discoverStoryCover } = require('../_lib/cover-image');
const { supabase, table } = require('../_lib/supabase');
const { audit } = require('../_lib/audit');

module.exports = async (req, res) => {
  if (!allowMethods(req, res, ['POST'])) return;
  if (!requireSameOrigin(req, res)) return;
  if (!requireAdmin(req, res)) return;

  try {
    const body = await parseJson(req);
    const sourceUrl = safeUrl(body.url);
    const youtubeUrl = safeUrl(body.youtube_url);
    if (!sourceUrl && !youtubeUrl) return json(res, 400, { error: 'Truyện chưa có link nguồn hoặc YouTube hợp lệ.' });

    const cover = await discoverStoryCover({ sourceUrl, youtubeUrl });
    if (!cover.found || !cover.imageUrl) {
      return json(res, 200, {
        found: false,
        reason: cover.reason || 'Không tìm thấy ảnh bìa hợp lệ.',
        attempts: cover.attempts || [],
      });
    }

    const storyId = Number(body.story_id || 0);
    const responsePayload = {
      found: true,
      image_url: cover.imageUrl,
      provider: cover.provider,
      validated: cover.validation?.valid === true,
      validation: cover.validation || null,
    };
    if (!storyId) return json(res, 200, responsePayload);
    if (!Number.isInteger(storyId) || storyId < 1) return json(res, 400, { error: 'ID truyện không hợp lệ.' });

    const updated = await supabase(`${table}?id=eq.${storyId}`, {
      method: 'PATCH',
      body: JSON.stringify({ thumbnail_url: cover.imageUrl, updatedat: new Date().toISOString() }),
    });
    const story = Array.isArray(updated) ? updated[0] : updated;
    if (!story) return json(res, 404, { error: 'Không tìm thấy truyện.' });
    const checkedUrl = cover.provider === 'youtube' ? youtubeUrl : sourceUrl;
    await audit('story.find_cover', 'story', storyId, {
      source: checkedUrl ? new URL(checkedUrl).hostname : '',
      provider: cover.provider,
      validated: true,
    });
    return json(res, 200, { ...responsePayload, story });
  } catch (error) {
    return json(res, error.status || 500, { error: error.message || 'Không tìm được ảnh bìa.' });
  }
};
