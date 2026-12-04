import { createTextBlock } from '../../shared/dom.js';
import { addToHistory, getPeriodStart, groupHistory, indexCatalogGenres, readHistoryFile, summarizeHistory } from './history.js';

const yearFormat = new Intl.DateTimeFormat('ko-KR', { year: 'numeric' });
const monthFormat = new Intl.DateTimeFormat('ko-KR', { year: 'numeric', month: 'long' });
const dateFormat = new Intl.DateTimeFormat('ko-KR', { dateStyle: 'medium' });
const numberFormat = new Intl.NumberFormat('ko-KR');
const percentFormat = new Intl.NumberFormat('ko-KR', { style: 'percent', maximumFractionDigits: 1 });

function formatPeriod(start, unit) {
  if (unit === 'year') {
    return yearFormat.format(start);
  }
  if (unit === 'month') {
    return monthFormat.format(start);
  }

  const end = new Date(start);
  end.setDate(end.getDate() + 6);
  return dateFormat.formatRange(start, end);
}

function formatDuration(playedMs) {
  const minutes = Math.floor(playedMs / 60_000);
  if (minutes >= 60) {
    return `${numberFormat.format(Math.floor(minutes / 60))}시간 ${minutes % 60}분`;
  }
  if (minutes > 0) {
    return `${minutes}분 ${Math.floor(playedMs / 1000) % 60}초`;
  }
  return playedMs >= 1000 ? `${Math.floor(playedMs / 1000)}초` : '1초 미만';
}

function renderRanks(list, items) {
  list.replaceChildren(...items.map((item, index) => {
    const row = document.createElement('li');
    const rank = createTextBlock('span', String(index + 1), 'listening-rank');
    rank.setAttribute('aria-hidden', 'true');

    const details = document.createElement('div');
    details.append(createTextBlock('strong', item.title));
    if (item.artist) {
      details.append(createTextBlock('small', `${item.artist} · 기록 ${numberFormat.format(item.plays)}회`));
    }
    const bar = document.createElement('span');
    bar.className = 'listening-bar';
    bar.setAttribute('aria-hidden', 'true');
    bar.style.setProperty('--listening-bar-fill', `${item.playedMs / items[0].playedMs * 100}%`);
    details.append(bar);

    const duration = createTextBlock('span', formatDuration(item.playedMs), 'listening-duration');
    row.append(rank, details, duration);
    return row;
  }));
}

function bindListeningPage(view, localGenreCatalog) {
  const openButton = view.querySelector('#listening-open-files');
  const fileInput = view.querySelector('#listening-files');
  const clearButton = view.querySelector('#listening-clear');
  const status = view.querySelector('#listening-status');
  const results = view.querySelector('#listening-results');
  const units = view.querySelector('.listening-periods');
  const select = view.querySelector('#listening-period');
  const totalTime = view.querySelector('#listening-total-time');
  const tracks = view.querySelector('#listening-tracks');
  const genres = view.querySelector('#listening-genres');
  const coverage = view.querySelector('#listening-coverage');
  const noGenres = view.querySelector('#listening-no-genres');

  let periods = null;
  let anchor = null;
  let catalogIndex = new Map();

  function currentUnit() {
    return units.querySelector('input:checked').value;
  }

  function renderResults() {
    const group = periods[currentUnit()].get(Number(select.value));
    const summary = summarizeHistory(group.events, catalogIndex);
    totalTime.textContent = formatDuration(summary.totalMs);
    coverage.textContent = `MusicDigger 장르와 일치한 곡의 청취 시간 ${percentFormat.format(summary.matchedMs / summary.totalMs)}`;
    noGenres.hidden = summary.genres.length > 0;
    renderRanks(tracks, summary.tracks);
    renderRanks(genres, summary.genres);
  }

  function renderPeriods() {
    const unit = currentUnit();
    const starts = [...periods[unit].keys()].sort((a, b) => b - a);
    select.replaceChildren(...starts.map(start => new Option(formatPeriod(start, unit), String(start))));
    select.value = String(getPeriodStart(anchor, unit));
    renderResults();
  }

  openButton.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const files = [...fileInput.files];
    fileInput.value = '';
    if (!files.length || openButton.disabled) {
      return;
    }

    openButton.disabled = true;
    clearButton.disabled = true;
    status.textContent = '재생 기록을 읽는 중이에요…';
    const history = new Map();
    let skippedFiles = 0;

    try {
      for (const file of files) {
        try {
          const events = readHistoryFile(await file.text());
          if (events.length) {
            addToHistory(history, events);
          } else {
            skippedFiles += 1;
          }
        } catch {
          skippedFiles += 1;
        }
      }

      if (!history.size) {
        status.textContent = '읽을 수 있는 음악 재생 기록이 없어요. 압축을 푼 전체 스트리밍 기록 JSON 파일을 선택해 주세요.';
        return;
      }

      catalogIndex = indexCatalogGenres(await localGenreCatalog);
      const grouped = groupHistory(history.values());
      periods = grouped.periods;
      anchor = grouped.latest;
      renderPeriods();
      results.hidden = false;
      clearButton.hidden = false;
      openButton.textContent = '다른 기록 파일 열기';
      const imported = `재생 기록 ${numberFormat.format(history.size)}건을 불러왔어요.`;
      status.textContent = skippedFiles ? `${imported} 읽을 수 있는 음악 기록이 없는 파일 ${skippedFiles}개를 건너뛰었어요.` : imported;
    } catch {
      status.textContent = '재생 기록을 불러오지 못했어요. 다시 시도해 주세요.';
    } finally {
      openButton.disabled = false;
      clearButton.disabled = false;
    }
  });

  units.addEventListener('change', renderPeriods);
  select.addEventListener('change', () => {
    anchor = periods[currentUnit()].get(Number(select.value)).latest;
    renderResults();
  });
  clearButton.addEventListener('click', () => {
    periods = null;
    anchor = null;
    tracks.replaceChildren();
    genres.replaceChildren();
    select.replaceChildren();
    totalTime.textContent = '';
    coverage.textContent = '';
    results.hidden = true;
    clearButton.hidden = true;
    openButton.textContent = '기록 파일 열기';
    openButton.focus();
    status.textContent = '이 탭의 재생 기록을 지웠어요.';
  });
}

export { bindListeningPage };
