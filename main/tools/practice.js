// Agent tools: language practice (speech recognition and the voice switch to the language practiced).
// Registered in ../tools.js (TOOLS), which also filters them by group (activeTools).
const store = require('../store');
const { obj, str, guardWrite } = require('./common');

module.exports = [
  {
    name: 'language_practice',
    group: 'practice',
    description:
      'Start or end a speaking practice in a language when the user asks ("let\'s practice Spanish", "stop practice"). While it is on, speech recognition listens for that language and your replies are spoken by a voice for it, so reply in that language at their level. language: an ISO code like es, fr, de, it, pt, ja, zh, ko, ru, nl, or "off".',
    parameters: obj({ language: str('ISO 639-1 code (es, fr, de, ja…) or "off"') }, ['language']),
    run: async (a, ctx) => {
      const code = String(a.language || '').trim().toLowerCase();
      if (code !== 'off' && !/^[a-z]{2,3}(-[a-z]{2})?$/.test(code)) throw new Error('Use an ISO language code like "es" or "ja", or "off".');
      await guardWrite(ctx, code === 'off' ? 'End language practice' : `Start language practice (${code})`);
      await store.setSettings({ learning: { practiceLanguage: code === 'off' ? '' : code } });
      ctx.emit({ type: 'settings_changed' });
      return code === 'off' ? { practice: 'off' } : { practice: code, note: 'Speech recognition and your voice switch to this language from your next reply.' };
    },
  },
];
