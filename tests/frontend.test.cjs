const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');

test('frontend save, sync, keyboard, and export regressions', async (t) => {
  const root = path.resolve(__dirname, '..');
  const server = http.createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url, 'http://localhost').pathname;
      const file = path.resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname));
      if (!file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
      const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };
      res.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream');
      res.end(await fs.readFile(file));
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true,
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
  t.after(async () => { await browser.close(); await new Promise(resolve => server.close(resolve)); });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  let failPosts = false;
  let remote = [];
  await page.route('https://script.google.com/**', async route => {
    if (route.request().method() === 'POST' && failPosts) {
      await route.fulfill({ status: 503, body: 'Unavailable' });
    } else {
      await route.fulfill({ json: { success: true, games: remote } });
    }
  });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.waitForFunction(() => document.getElementById('syncStatusText').textContent === 'Synced');
  await t.test('failed upload preserves pending edits and reports pending', async () => {
    remote = [{ id: 'g1', points: 10, season: '2026–27', gameNumber: 1 }];
    failPosts = true;
    const result = await page.evaluate(async () => {
      writeCompletedGames([{ id: 'g1', points: 20, season: CURRENT_SEASON, gameNumber: 1, syncStatus: 'pending' }]);
      await synchronizeCompletedGames();
      return { game: readCompletedGames()[0], status: syncStatusText.textContent };
    });
    assert.equal(result.game.points, 20);
    assert.equal(result.game.syncStatus, 'pending');
    assert.match(result.status, /will retry/);
  });
  await t.test('old acknowledgment cannot acknowledge a newer edit', async () => {
    assert.equal(await page.evaluate(() => {
      const uploaded = readCompletedGames()[0];
      updateCompletedGame({ ...uploaded, points: 30 });
      markGameSynced(uploaded);
      return readCompletedGames()[0].syncStatus;
    }), 'pending');
  });
  await t.test('background sync keeps the active game number', async () => {
    assert.equal(await page.evaluate(async () => {
      gameIsActive = true;
      currentGameNumber = 7;
      writeActiveGame();
      await synchronizeCompletedGames();
      return currentGameNumber;
    }), 7);
  });
  await t.test('dialogs trap focus and restore it on Escape', async () => {
    await page.evaluate(() => {
      newGameButton.focus();
      openModal(replaceGameModal);
    });
    await page.waitForFunction(() => replaceGameModal.contains(document.activeElement));
    await page.evaluate(() => {
      const items = replaceGameModal.querySelectorAll(focusableSelector);
      items[items.length - 1].focus();
    });
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement === replaceGameModal.querySelector(focusableSelector)), true);
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.activeElement === newGameButton), true);
  });
  await t.test('storage failures warn without throwing away the active game', async () => {
    assert.equal(await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = () => { throw new DOMException('Full', 'QuotaExceededError'); };
      try {
        writeActiveGame();
        return !document.getElementById('storageWarning').hidden && gameIsActive;
      } finally { Storage.prototype.setItem = original; }
    }), true);
  });
  await t.test('PNG export produces a shareable file', async () => {
    const file = await page.evaluate(async () => {
      const file = await createStatCardFile({ id: 'g1', season: CURRENT_SEASON, gameNumber: 1, opponent: 'Test', date: '2026-11-08' });
      return { type: file.type, size: file.size, name: file.name };
    });
    assert.equal(file.type, 'image/png');
    assert.ok(file.size > 1000);
    assert.match(file.name, /\.png$/);
  });
  await t.test('failed deletion stays queued and cannot reappear from the server', async () => {
    const result = await page.evaluate(async () => {
      window.confirm = () => true;
      deleteCompletedGame('g1');
      await syncPromise;
      return { games: readCompletedGames(), deleted: readDeletedGameIds() };
    });
    assert.equal(result.games.length, 0);
    assert.deepEqual(result.deleted, ['g1']);
  });
  await t.test('game entry, resume, corrections, and completion work together', async () => {
    remote = [];
    await page.evaluate(() => { gameIsActive = false; localStorage.clear(); });
    await page.reload();
    await page.waitForFunction(() => document.getElementById('syncStatusText').textContent === 'Synced');
    await page.click('#newGameButton');
    await page.fill('#playerNumber', '2');
    await page.fill('#opponentInput', 'Test Opponent');
    await page.locator('#gameSetupForm').evaluate(form => form.requestSubmit());
    await page.click('[data-action="2pt-made"]');
    await page.click('[data-action="3pt-made"]');
    await page.click('[data-action="oreb"]');
    assert.equal(await page.locator('#points').textContent(), '5');
    await page.reload();
    await page.click('#resumeGameButton');
    assert.equal(await page.locator('#points').textContent(), '5');
    await page.click('[data-action="3pt-made"]');
    await page.click('[data-action="3pt-made"]');
    await page.waitForFunction(() => document.querySelector('.hud-toast').textContent.includes('Three triples'));
    assert.match(await page.locator('#recentActions').textContent(), /3PT MADE/);
    await page.evaluate(() => {
      correctRecordedAction('3pt-made');
      correctRecordedAction('3pt-made');
      correctRecordedAction('3pt-made');
    });
    assert.equal(await page.locator('#points').textContent(), '2');
    await page.click('#endGameButton');
    await page.locator('#teamScoreInput').focus();
    await page.locator('#teamScoreInput').pressSequentially('50');
    await page.locator('#opponentScoreInput').focus();
    await page.locator('#opponentScoreInput').pressSequentially('40');
    const failure = await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = () => { throw new DOMException('Full', 'QuotaExceededError'); };
      try {
        confirmEndGameButton.click();
        return { active: gameIsActive, message: scoreMessage.textContent };
      } finally { Storage.prototype.setItem = original; }
    });
    assert.equal(failure.active, true);
    assert.match(failure.message, /could not be saved/);
    await page.click('#confirmEndGame');
    const game = await page.evaluate(() => readCompletedGames()[0]);
    assert.equal(game.points, 2);
    assert.equal(game.rebounds, 1);
    assert.equal(game.result, 'W');
    assert.equal(await page.evaluate(() => readActiveGame()), null);
  });
  await t.test('Court HUD stays usable across phone and desktop screens', async () => {
    for (const width of [320, 390, 720, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      await page.evaluate(() => renderGameHistory());
      for (const screen of ['homeScreen', 'setupScreen', 'gameScreen', 'seasonStatsScreen', 'historyScreen', 'gameDetailScreen']) {
        await page.evaluate(screen => {
          if (screen === 'seasonStatsScreen') renderSeasonStats();
          if (screen === 'gameDetailScreen') renderGameDetail(readCompletedGames()[0]);
          showScreen(document.getElementById(screen));
        }, screen);
        const dimensions = await page.evaluate(() => ({ viewport: innerWidth, content: document.documentElement.scrollWidth }));
        assert.ok(dimensions.content <= dimensions.viewport, `${screen} overflows at ${width}px`);
      }
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.click('#editGameButton');
    await page.fill('#editOpponent', 'Updated Opponent');
    await page.click('#saveEditGame');
    assert.equal(await page.evaluate(() => readCompletedGames()[0].opponent), 'Updated Opponent');
    assert.equal(await page.evaluate(() => document.querySelector('.modal-backdrop.is-open')), null);
    const style = await page.evaluate(() => {
      const made = document.querySelector('.btn-made');
      return { radius: getComputedStyle(made).borderRadius, min: parseFloat(getComputedStyle(made).minHeight), bg: getComputedStyle(document.body).backgroundColor };
    });
    assert.equal(style.radius, '2px');
    assert.ok(style.min >= 56);
    assert.equal(style.bg, 'rgb(26, 28, 32)');
    const depth = await page.evaluate(() => {
      const bg = selector => getComputedStyle(document.querySelector(selector)).backgroundColor;
      return { panel: bg('.card'), header: bg('.game-header'), tile: bg('.stat'),
        input: bg('#opponentInput'), scoreRow: bg('.final-score-grid'),
        muted: getComputedStyle(document.querySelector('.eyebrow')).color };
    });
    assert.equal(depth.panel, 'rgb(35, 38, 43)');
    assert.equal(depth.header, 'rgb(13, 14, 16)');
    assert.equal(depth.tile, 'rgb(18, 20, 23)');
    assert.equal(depth.input, 'rgb(18, 20, 23)');
    assert.equal(depth.scoreRow, 'rgb(13, 14, 16)');
    const luminance = rgb => rgb.map(channel => {
      channel /= 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    }).reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
    const muted = depth.muted.match(/[\d.]+/g).map(Number);
    for (const surface of [[26, 28, 32], [35, 38, 43]]) {
      const visibleText = muted.slice(0, 3).map((channel, index) => channel * muted[3] + surface[index] * (1 - muted[3]));
      const ratio = (luminance(visibleText) + 0.05) / (luminance(surface) + 0.05);
      assert.ok(ratio >= 4.5, `Muted-label contrast ${ratio.toFixed(2)} must meet AA`);
    }
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.btn-made')).animationName), 'none');
    await page.evaluate(() => { gameIsActive = true; showScreen(gameScreen); });
    await page.click('#exitGameButton');
    await page.click('#keepGameButton');
    assert.equal(await page.evaluate(() => gameIsActive), true);
    await page.click('#exitGameButton');
    await page.click('#discardGameButton');
    assert.equal(await page.evaluate(() => readActiveGame()), null);
  });
  await t.test('history filters game types, retains selection, and handles deletion and empty results', async () => {
    await page.evaluate(async () => {
      await syncPromise;
      const base = readCompletedGames()[0];
      writeCompletedGames(['Regular Season', 'Tournament', 'Preseason', 'Club'].map((type, index) => ({
        ...base, id: `filter-${index}`, type, gameNumber: index + 1, syncStatus: 'pending'
      })).concat({ ...base, id: 'old-season', season: '2025–26', type: 'Tournament' }));
      renderGameHistory();
      showScreen(historyScreen);
    });
    assert.equal(await page.locator('#historyList .history-game-card').count(), 4);
    for (const type of ['Regular Season', 'Preseason', 'Club', 'Tournament']) {
      await page.selectOption('#historyTypeFilter', type);
      assert.equal(await page.locator('#historyList .history-game-card').count(), 1);
      assert.equal(await page.locator('#historyGameCount').textContent(), '1');
      assert.equal(await page.locator('#historyTypeFilter').inputValue(), type);
    }
    await page.locator('#historyList .history-game-card').click();
    await page.click('#detailBackButton');
    assert.equal(await page.locator('#historyTypeFilter').inputValue(), 'Tournament');
    assert.equal(await page.locator('#historyList .history-game-card').count(), 1);
    await page.evaluate(() => { window.confirm = () => true; deleteCompletedGame('filter-1'); });
    await page.waitForFunction(() => document.getElementById('historyGameCount').textContent === '0');
    assert.equal(await page.locator('#historyEmpty').isVisible(), true);
    assert.match(await page.locator('#historyEmpty strong').textContent(), /tournament/);
    await page.selectOption('#historyTypeFilter', 'All');
    assert.equal(await page.locator('#historyList .history-game-card').count(), 3);
    assert.equal(await page.locator('#historyEmpty').isVisible(), false);
    assert.equal(await page.evaluate(() => currentSeasonFilter), 'All');
    await page.evaluate(() => { currentHistoryFilter = 'Club'; renderGameHistory(); });
    await page.evaluate(async () => { await synchronizeCompletedGames(); });
    assert.equal(await page.locator('#historyTypeFilter').inputValue(), 'Club');
    assert.equal(await page.locator('#historyList .history-game-card').count(), 1);
  });
  await t.test('history swipes reveal only the matching action and share the correct game', async () => {
    await page.evaluate(() => {
      currentHistoryFilter = 'All';
      renderGameHistory();
      showScreen(historyScreen);
      Object.defineProperty(navigator, 'share', { configurable: true, value: async data => {
        window.sharedHistoryGame = { keys: Object.keys(data), name: data.files[0].name, type: data.files[0].type };
      }});
      Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => true });
    });
    const row = page.locator('.history-swipe-row').first();
    const card = row.locator('.history-game-card');
    const swipe = async delta => {
      const box = await card.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + 40);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + delta, box.y + 40, { steps: 8 });
      await page.mouse.up();
    };
    assert.equal(await row.locator('.history-delete-button').isVisible(), false);
    assert.equal(await row.locator('.history-share-button').isVisible(), false);
    await swipe(25);
    assert.equal(await row.locator('.history-share-button').isVisible(), false);
    await swipe(120);
    assert.equal(await row.locator('.history-share-button').isVisible(), true);
    assert.equal(await row.locator('.history-delete-button').isVisible(), false);
    assert.equal(await page.locator('#historyScreen').isVisible(), true);
    const expected = await page.evaluate(() => getStatCardFilename(readCompletedGames().filter(game => game.season === CURRENT_SEASON).sort((a,b) => b.gameNumber-a.gameNumber)[0]));
    await row.locator('.history-share-button').click();
    await page.waitForFunction(() => window.sharedHistoryGame);
    assert.deepEqual(await page.evaluate(() => window.sharedHistoryGame), { keys: ['files'], name: expected, type: 'image/png' });
    await card.click();
    assert.equal(await row.locator('.history-share-button').isVisible(), false);
    await swipe(-120);
    assert.equal(await row.locator('.history-delete-button').isVisible(), true);
    assert.equal(await row.locator('.history-share-button').isVisible(), false);
    await page.evaluate(() => { window.confirm = () => false; });
    const count = await page.locator('.history-swipe-row').count();
    await row.locator('.history-delete-button').click();
    assert.equal(await page.locator('.history-swipe-row').count(), count);
    await card.click();
    await card.focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await row.locator('.history-share-button').isVisible(), true);
    await page.keyboard.press('Escape');
    assert.equal(await row.locator('.history-share-button').isVisible(), false);
    await card.click();
    assert.equal(await page.locator('#gameDetailScreen').isVisible(), true);
    await page.click('#detailBackButton');
    const touch = await page.context().newCDPSession(page);
    const touchSwipe = async (dx, dy = 0, cancel = false) => {
      const box = await card.boundingBox();
      const x = box.x + box.width / 2;
      const y = box.y + 40;
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      for (let step = 1; step <= 8; step++) {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx * step / 8, y: y + dy * step / 8 }] });
      }
      await touch.send('Input.dispatchTouchEvent', { type: cancel ? 'touchCancel' : 'touchEnd', touchPoints: [] });
    };
    await touchSwipe(-120);
    assert.equal(await row.locator('.history-delete-button').isVisible(), true);
    await card.click();
    await touchSwipe(120);
    assert.equal(await row.locator('.history-share-button').isVisible(), true);
    assert.equal(await row.locator('.history-delete-button').isVisible(), false);
    await card.click();
    await touchSwipe(-25, 0, true);
    assert.equal(await row.locator('.history-delete-button').isVisible(), false);
    assert.equal(await row.locator('.history-share-button').isVisible(), false);
    await touch.detach();
  });
  await t.test('Other Stats rows and tap feedback stay correct for every stat', async () => {
    await page.evaluate(() => { resetGameStats(); gameIsActive = true; showScreen(gameScreen); updateDisplay(); });
    const actions = ['oreb', 'dreb', 'steal', 'block', 'assist', 'turnover', 'foul'];
    const fields = ['offensiveRebounds', 'defensiveRebounds', 'steals', 'blocks', 'assists', 'turnovers', 'fouls'];
    assert.deepEqual(await page.locator('.other-stats-card [data-action]').evaluateAll(buttons => buttons.map(button => button.dataset.action)), actions);
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 1000 });
      const boxes = await page.locator('.other-stats-card [data-action]').evaluateAll(buttons => buttons.map(button => {
        const box = button.getBoundingClientRect(); return { top: box.top, left: box.left, width: box.width };
      }));
      for (let row = 0; row < 3; row++) {
        assert.equal(boxes[row * 2].top, boxes[row * 2 + 1].top);
        assert.ok(boxes[row * 2].left < boxes[row * 2 + 1].left);
      }
      assert.ok(boxes[6].top > boxes[5].top);
      assert.ok(boxes[6].width > boxes[0].width * 1.8);
    }
    await page.setViewportSize({ width: 390, height: 1000 });
    await page.locator('.other-stats-card').scrollIntoViewIfNeeded();
    for (let index = 0; index < actions.length; index++) {
      const button = page.locator(`[data-action="${actions[index]}"]`);
      await button.click();
      assert.equal(await page.evaluate(field => stats[field], fields[index]), 1);
      assert.equal(await button.evaluate(element => getComputedStyle(element, '::after').content), 'none');
      assert.equal(await button.evaluate(element => getComputedStyle(element).animationName), 'none');
    }
    await page.clock.install();
    const assist = page.locator('[data-action="assist"]');
    await assist.click();
    await page.clock.fastForward(300);
    await assist.click();
    await page.clock.fastForward(300);
    assert.equal(await assist.evaluate(element => element.classList.contains('stat-recorded')), true);
    await page.clock.fastForward(300);
    assert.equal(await assist.evaluate(element => element.classList.contains('stat-recorded')), false);
    assert.equal(await page.evaluate(() => stats.assists), 3);
    await page.clock.resume();
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await assist.click();
    assert.equal(await assist.evaluate(element => getComputedStyle(element).animationName), 'hud-tap');
    assert.equal(await assist.locator('.shot-float').textContent(), '+1');
    assert.equal(await assist.evaluate(element => getComputedStyle(element, '::after').content), 'none');
  });
  await t.test('opponent initials capitalize during typing and save in setup and edits', async () => {
    await page.evaluate(() => { gameIsActive = false; prepareNewGameForm(); showScreen(setupScreen); });
    await page.locator('#opponentInput').pressSequentially('lincoln high KHS');
    assert.equal(await page.locator('#opponentInput').inputValue(), 'Lincoln High KHS');
    await page.locator('#opponentInput').fill("st. mary's north-west");
    assert.equal(await page.locator('#opponentInput').inputValue(), "St. Mary's North-West");
    await page.locator('#opponentInput').evaluate(input => input.setSelectionRange(4, 4));
    await page.keyboard.insertText('new ');
    assert.equal(await page.locator('#opponentInput').inputValue(), "St. New Mary's North-West");
    assert.equal(await page.locator('#opponentInput').evaluate(input => input.selectionStart), 8);
    await page.locator('#gameSetupForm').evaluate(form => form.requestSubmit());
    assert.equal(await page.evaluate(() => currentGame.opponent), "St. New Mary's North-West");
    await page.evaluate(() => { renderGameDetail(readCompletedGames()[0]); showScreen(gameDetailScreen); openEditGame(); });
    await page.fill('#editOpponent', 'east valley KHS');
    assert.equal(await page.locator('#editOpponent').inputValue(), 'East Valley KHS');
    await page.click('#saveEditGame');
    assert.equal(await page.evaluate(() => selectedDetailGame.opponent), 'East Valley KHS');
  });
  await t.test('tablet recording controls fit without scrolling or covering Personal Foul', async () => {
    await page.evaluate(() => { gameIsActive = true; updateGameHeader(); showScreen(gameScreen); });
    for (const [width, height] of [[768,1024], [1024,768], [820,1180], [1180,820], [1024,600], [768,640]]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => window.scrollTo(0,0));
      const layout = await page.evaluate(() => {
        const screen = gameScreen.getBoundingClientRect();
        const scoring = document.querySelector('.shooting-card').getBoundingClientRect();
        const other = document.querySelector('.other-stats-card').getBoundingClientRect();
        return { bottom: screen.bottom, width: screen.width, scoringWidth: scoring.width, otherWidth: other.width, scoringTop: scoring.top, otherTop: other.top };
      });
      assert.ok(layout.bottom >= height - 12 && layout.bottom <= height, `Layout must fill ${width}x${height}`);
      if (height > width) {
        assert.equal(layout.scoringWidth, layout.width);
        assert.equal(layout.otherWidth, layout.width);
        assert.ok(layout.otherTop > layout.scoringTop);
      } else {
        assert.equal(layout.scoringTop, layout.otherTop);
      }
      const controls = await page.locator('#gameScreen [data-action], #undoButton, #endGameButton, #exitGameButton').evaluateAll(buttons => buttons.map(button => {
        const box = button.getBoundingClientRect();
        const topmost = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return { action: button.dataset.action || button.id, top: box.top, bottom: box.bottom, height: box.height, uncovered: topmost === button || button.contains(topmost) };
      }));
      for (const control of controls) {
        assert.ok(control.top >= 0 && control.bottom <= height, `${control.action} outside ${width}x${height}: ${control.top}-${control.bottom}`);
        assert.ok(control.uncovered, `${control.action} covered at ${width}x${height}`);
        if (control.action !== 'exitGameButton') assert.ok(control.height >= 56, `${control.action} tap target shrank`);
      }
    }
    const before = await page.evaluate(() => stats.fouls);
    await page.click('[data-action="foul"]');
    assert.equal(await page.evaluate(() => stats.fouls), before + 1);
  });
  await t.test('built-in score keypad supports both teams, corrections, validation, and editing', async () => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.evaluate(() => { showScreen(gameScreen); gameIsActive = true; });
    await page.click('#endGameButton');
    const pad = page.locator('#endGameModal .score-keypad');
    const key = async value => pad.locator(`[data-score-key="${value}"]`).click();
    assert.equal(await page.locator('#teamScoreInput').getAttribute('inputmode'), 'none');
    assert.equal(await page.locator('#teamScoreInput').evaluate(input => input.readOnly), true);
    await page.click('#confirmEndGame');
    assert.match(await page.locator('#scoreMessage').textContent(), /Enter both final scores/);
    await key('5'); await key('4');
    assert.equal(await page.locator('#teamScoreInput').inputValue(), '54');
    await key('backspace'); await key('6');
    assert.equal(await page.locator('#teamScoreInput').inputValue(), '56');
    await pad.locator('.score-keypad-next').click();
    await key('4'); await key('0');
    assert.equal(await page.locator('#opponentScoreInput').inputValue(), '40');
    assert.equal(await page.locator('#opponentScoreInput').evaluate(input => getComputedStyle(input).outlineStyle), 'solid');
    await key('clear'); await key('0');
    assert.equal(await page.locator('#opponentScoreInput').inputValue(), '0');
    for (const [width,height] of [[768,1024],[1024,768]]) {
      await page.setViewportSize({width,height});
      for (const digit of ['1','9','0','backspace']) {
        await pad.locator(`[data-score-key="${digit}"]`).scrollIntoViewIfNeeded();
        assert.equal(await pad.locator(`[data-score-key="${digit}"]`).isVisible(), true);
      }
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
      assert.equal(overflow, false);
    }
    await page.click('#confirmEndGame');
    const game = await page.evaluate(() => readCompletedGames().at(-1));
    assert.equal(game.teamScore, 56); assert.equal(game.opponentScore, 0);
    await page.evaluate(() => { renderGameDetail(readCompletedGames().at(-1)); showScreen(gameDetailScreen); });
    await page.click('#editGameButton');
    await page.locator('#editTeamScore').focus();
    const editPad = page.locator('#editGameModal .score-keypad');
    await editPad.locator('[data-score-key="7"]').click();
    assert.equal(await page.locator('#editTeamScore').inputValue(), '7');
    await editPad.locator('.score-keypad-next').click();
    await page.locator('#editOpponentScore').pressSequentially('12');
    assert.equal(await page.locator('#editOpponentScore').inputValue(), '12');
    await page.click('#saveEditGame');
    assert.equal(await page.evaluate(() => selectedDetailGame.teamScore), 7);
    assert.equal(await page.evaluate(() => selectedDetailGame.opponentScore), 12);
    await page.click('#editGameButton');
    await editPad.locator('[data-score-key="clear"]').click();
    await page.click('#saveEditGame');
    assert.equal(await page.locator('#editGameModal').getAttribute('aria-hidden'), 'false');
    await page.click('#cancelEditGame');
  });
  assert.deepEqual(errors, []);
});
