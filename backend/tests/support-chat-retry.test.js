'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const chat = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/features/support/SupportChat.tsx'), 'utf8');

test('uncertain support sends retry the same request and only text is restorable after refresh', () => {
  assert.match(chat, /btcbox\.support\.pending\.v2\." \+ uid/);
  assert.match(chat, /window\.sessionStorage\.getItem\(accountKey\)/);
  assert.match(chat, /if \(!attachment\) \{[\s\S]*?window\.sessionStorage\.setItem\(accountKey, JSON\.stringify\(\{ request_id: requestId, content \}\)\)/);
  assert.match(chat, /pending\?\.requestId \|\| window\.crypto\.randomUUID\(\)/);
  assert.match(chat, /const content = pending \? pending\.content : draft\.trim\(\)/);
  assert.match(chat, /const attachment = pending \? pending\.image : image/);
  assert.match(chat, /sendSupportMessage\(content, requestId, attachment\)/);
  assert.match(chat, /await sendSupportMessage[\s\S]*?window\.sessionStorage\.removeItem\(accountKey\)/);
  assert.match(chat, /setDraft\(""\);\s*setImage\(undefined\);\s*setPending\(null\);/);
});

test('support history and unfinished sends are isolated by account UID', () => {
  assert.match(chat, /<Conversation key=\{accountUid\} uid=\{accountUid\}/);
  assert.match(chat, /if \(signal\.aborted\) return;\s*setMessages/);
  assert.match(chat, /initial\.abort\(\); background\?\.abort\(\)/);
  assert.match(chat, /return \(\) => \{ alive\.current = false; \}/);
  assert.match(chat, /if \(!alive\.current\) return;/);
});
