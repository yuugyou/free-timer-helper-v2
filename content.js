(function () {
  // 仅作用于 freee 管理页
  const hostAllowed = window.location.hostname === "kintaiplus.freee.co.jp";
  const pathAllowed = window.location.pathname.startsWith("/admin/");

  if (!hostAllowed || !pathAllowed) {
    console.log("[freee-time-helper] skipped: not target host/path", window.location.href);
    return;
  }

  // ===== 可调常量 =====
  const DAILY_WORK_MINUTES = 8 * 60; // 标准工时：8 小时
  const OVERTIME_LIMIT_MINUTES = 45 * 60; // 加班上限：45 小时
  const OVERTIME_WARNING_PERCENT = 50; // 加班进度预警阈值：50%
  const OVERTIME_DANGER_PERCENT = 85; // 加班进度警戒阈值：85%
  const PANEL_ID = "freee-time-helper-panel";

  // ===== 通用工具 =====
  function normalizeText(text) {
    return (text || "").replace(/\s+/g, "");
  }

  // 读取当前页面显示的月份（优先用 select_year_month_picker）
  function getCurrentMonthText() {
    const monthInput = document.querySelector("#select_year_month_picker");
    if (monthInput && monthInput.value) {
      const monthValue = String(monthInput.value).trim().replace(/[^\d/]/g, "");
      if (/\d{4}\/\d{2}/.test(monthValue)) {
        return monthValue;
      }
    }

    const headerText = document.body.innerText || "";
    const headerMatch = headerText.match(/(\d{4})\/(\d{2})\/01/);
    if (headerMatch) {
      return `${headerMatch[1]}/${headerMatch[2]}`;
    }

    return "";
  }

  // 解析 freee 时间文本，如 "8.08" / "7.51"
  function parseFreeeTimeToMinutes(value) {
    if (!value) return null;

    const text = value.trim().replace(/\s+/g, "");
    const match = text.match(/^(-?\d+)[.:](\d{2})$/);
    if (!match) return null;

    const hours = Number(match[1]);
    const minutes = Number(match[2]);

    if (Number.isNaN(hours) || Number.isNaN(minutes)) return null;
    if (minutes < 0 || minutes >= 60) return null;

    return hours * 60 + minutes;
  }

  // HH:mm 解析（用于出勤/退勤时间计算）
  function parseClockTime(text) {
    if (!text) return null;

    const match = text.match(/(\d{1,2}):(\d{2})/);
    if (!match) return null;

    const hours = Number(match[1]);
    const minutes = Number(match[2]);

    if (Number.isNaN(hours) || Number.isNaN(minutes)) return null;
    if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;

    return { hours, minutes };
  }

  // 由出退勤时间推导工时（用于缺少所定/労働合計时的兜底）
  function parseClockPairToMinutes(clockInText, clockOutText, rest = 60) {
    const clockIn = parseClockTime(clockInText);
    const clockOut = parseClockTime(clockOutText);

    if (!clockIn || !clockOut) return null;

    let diffMinutes =
      clockOut.hours * 60 + clockOut.minutes - (clockIn.hours * 60 + clockIn.minutes);
    if (diffMinutes < 0) diffMinutes += 24 * 60;

    return Math.max(0, diffMinutes - rest);
  }

  // 分钟转文本："8時間00分"
  function formatMinutes(totalMinutes) {
    const sign = totalMinutes < 0 ? "-" : "";
    const abs = Math.abs(totalMinutes);
    const hours = Math.floor(abs / 60);
    const minutes = abs % 60;

    return `${sign}${hours}時間${String(minutes).padStart(2, "0")}分`;
  }

  function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }

  // 定位日別データ表：按列名文本打分，取最佳候选
  function findDailyDataTable() {
    const tables = Array.from(document.querySelectorAll("table"));

    let bestTable = null;
    let bestScore = -1;

    for (const table of tables) {
      const rawText = table.innerText || "";
      const text = normalizeText(rawText);
      const rows = Array.from(table.querySelectorAll("tr"));

      const hasDate = text.includes("日付");
      const hasSchedule = text.includes("スケジュール");
      const hasFlex = text.includes("フレックス");
      const hasPrescribed = text.includes("所定");
      const hasWorkTotal = text.includes("労働合計");

      let score = 0;
      if (hasDate) score += 2;
      if (hasSchedule) score += 2;
      if (hasFlex) score += 3;
      if (hasPrescribed) score += 2;
      if (hasWorkTotal) score += 1;
      if (rows.length > 5) score += 2;

      if (score > bestScore) {
        bestScore = score;
        bestTable = table;
      }
    }

    return bestScore >= 7 ? bestTable : null;
  }

  // 解析表头索引，后续按列采集
  function getHeaderIndexes(table) {
    const rows = Array.from(table.querySelectorAll("tr"));

    for (const row of rows) {
      const cells = Array.from(row.querySelectorAll("th, td")).map(cell => normalizeText(cell.innerText));

      const dateIndex = cells.findIndex(text => text.includes("日付"));
      const scheduleIndex = cells.findIndex(text => text.includes("スケジュール"));
      const workdayTypeIndex = cells.findIndex(text => text.includes("勤務日種別"));
      const clockInIndex = cells.findIndex(text => text === "出勤");
      const clockOutIndex = cells.findIndex(text => text === "退勤");
      const prescribedIndex = cells.findIndex(text => text === "所定");
      const breakIndex = cells.findIndex(text => text === "休憩" || text === "休憩時間" || text === "休憩合計");
      const workTotalIndex = cells.findIndex(text => text.includes("労働合計"));

      if (dateIndex !== -1 && scheduleIndex !== -1 && prescribedIndex !== -1) {
        return {
          headerRow: row,
          dateIndex,
          scheduleIndex,
          workdayTypeIndex,
          clockInIndex,
          clockOutIndex,
          prescribedIndex,
          workTotalIndex,
          breakIndex
        };
      }
    }

    return null;
  }

  function getDataRowsAfterHeader(table, headerRow) {
    const allRows = Array.from(table.querySelectorAll("tr"));
    const headerRowIndex = allRows.indexOf(headerRow);

    if (headerRowIndex === -1) return [];

    return allRows.slice(headerRowIndex + 1);
  }

  // 主计算逻辑：按“フレックス”行累加当月目标/实际/缺口
  function calculateFromDailyTable() {
    const table = findDailyDataTable();

    if (!table) {
      return {
        ok: false,
        message: "日別データの表を取得できませんでした。"
      };
    }

    const indexes = getHeaderIndexes(table);

    if (!indexes) {
      return {
        ok: false,
        message: "日別データの列名を取得できませんでした。"
      };
    }

    const rows = getDataRowsAfterHeader(table, indexes.headerRow);

    let flexWorkdayCount = 0;
    let completedMinutes = 0;
    let completedDayCount = 0;
    let remainingWorkdayCount = 0;
    let inProgressWorkdayCount = 0;

    const debugRows = [];

    for (const row of rows) {
      const cells = Array.from(row.querySelectorAll("td, th")).map(cell => cell.innerText.trim().replace(/\s+/g, " "));

      if (cells.length <= Math.max(indexes.dateIndex, indexes.scheduleIndex, indexes.prescribedIndex)) {
        continue;
      }

      const dateText = cells[indexes.dateIndex] || "";
      const scheduleText = cells[indexes.scheduleIndex] || "";
      const workdayTypeText = indexes.workdayTypeIndex !== -1 ? cells[indexes.workdayTypeIndex] || "" : "";
      const clockInText = indexes.clockInIndex !== -1 ? cells[indexes.clockInIndex] || "" : "";
      const clockOutText = indexes.clockOutIndex !== -1 ? cells[indexes.clockOutIndex] || "" : "";
      const prescribedText = cells[indexes.prescribedIndex] || "";
      const workTotalText = indexes.workTotalIndex !== -1 ? cells[indexes.workTotalIndex] || "" : "";
      const breakText = indexes.breakIndex !== -1 ? cells[indexes.breakIndex] || "" : "";
      const breakMinutes = parseFreeeTimeToMinutes(breakText);

      // 只统计含“フレックス”的行
      if (!scheduleText.includes("フレックス")) {
        continue;
      }

      flexWorkdayCount++;

      const prescribedMinutes = parseFreeeTimeToMinutes(prescribedText);
      const workTotalMinutes = parseFreeeTimeToMinutes(workTotalText);

      const hasClockIn = !!parseClockTime(clockInText);
      const hasClockOut = !!parseClockTime(clockOutText);
      const hasBothClockTimes = hasClockIn && hasClockOut;
      const hasSingleClockTime = (hasClockIn || hasClockOut) && !hasBothClockTimes;

      const workMinutesFromClockPair = hasBothClockTimes
        ? parseClockPairToMinutes(clockInText, clockOutText, breakMinutes ?? 60)
        : null;

      // 优先级：所定 > 労働合計 > 出退勤对时
      let completedWorkMinutes = null;
      if (hasSingleClockTime) {
        completedWorkMinutes = null;
      } else if (workTotalMinutes !== null && hasBothClockTimes) {
        completedWorkMinutes = workTotalMinutes;
      } else if (prescribedMinutes !== null && (prescribedMinutes > 0 || hasBothClockTimes)) {
        completedWorkMinutes = prescribedMinutes;
      } else if (workTotalMinutes !== null && (workTotalMinutes > 0 || hasBothClockTimes)) {
        completedWorkMinutes = workTotalMinutes;
      } else if (workMinutesFromClockPair !== null) {
        completedWorkMinutes = workMinutesFromClockPair;
      }

      if (completedWorkMinutes !== null) {
        completedMinutes += completedWorkMinutes;
        completedDayCount++;
      } else {
        remainingWorkdayCount++;
        if (hasSingleClockTime) {
          inProgressWorkdayCount++;
        }
      }

      debugRows.push({
        dateText,
        scheduleText,
        workdayTypeText,
        clockInText,
        clockOutText,
        prescribedText,
        workTotalText,
        workTotalMinutes,
        breakMinutes,
        completedWorkMinutes,
        hasSingleClockTime
      });
    }

    if (flexWorkdayCount === 0) {
      return {
        ok: false,
        message: "フレックス勤務日の行を取得できませんでした。"
      };
    }

    const monthlyTargetMinutes = flexWorkdayCount * DAILY_WORK_MINUTES;

    // currentGapMinutes = 缺口（>0 表示不足，<0 表示超时，未补足）
    // 这里默认未来剩余每一天按 8h 计算，便于形成保守预估。
    const currentGapMinutes = (monthlyTargetMinutes - completedMinutes) - (remainingWorkdayCount * DAILY_WORK_MINUTES);

    return {
      ok: true,
      flexWorkdayCount,
      completedDayCount,
      remainingWorkdayCount,
      monthlyTargetMinutes,
      completedMinutes,
      currentGapMinutes,
      inProgressWorkdayCount,
      debugRows
    };
  }

  const modeKey = "freee-time-helper-v2-mode";
  let mode = "average";
  try { if (localStorage.getItem(modeKey) === "today") mode = "today"; } catch {}
  const departure = globalThis.FreeeTimeMath.departure;
  function clock(n) { return String(Math.floor(n/60)).padStart(2,"0")+":"+String(n%60).padStart(2,"0"); }
  function todayRow(result, month) {
    const now = new Date();
    const current = now.getFullYear()+"/"+String(now.getMonth()+1).padStart(2,"0");
    if (month !== current) return null;
    return result.debugRows.find(r => {
      const m = r.dateText.match(/(?:(\d{4})[\/.-])?(\d{1,2})[\/.-](\d{1,2})/);
      const dayOnly = r.dateText.match(/^\s*(\d{1,2})\s*日/);
      const isToday = m ? Number(m[2])===now.getMonth()+1 && Number(m[3])===now.getDate() && (!m[1] || Number(m[1])===now.getFullYear()) : dayOnly && Number(dayOnly[1])===now.getDate();
      return isToday && parseClockTime(r.clockInText) && !parseClockTime(r.clockOutText);
    });
  }
  function render() {
    const result = calculateFromDailyTable();
    const month = getCurrentMonthText();
    const oldPanel = document.getElementById(PANEL_ID);
    if (!result.ok) { if (oldPanel) oldPanel.remove(); return; }
    const balance = -result.currentGapMinutes;
    const pos = balance < 0 ? 25 + 25 * Math.max(-1,balance/300) : 25 + 75*Math.min(1,balance/2700);
    const color = balance < 0 || balance >= 2295 ? "#d94b4b" : balance >= 1350 ? "#d99a32" : balance === 0 ? "#888" : "#3478d4";
    const overflow = balance < -300 || balance > 2700;
    const signed = (balance < 0 ? "−" : balance > 0 ? "+" : "±") + formatMinutes(Math.abs(balance));
    const today = todayRow(result,month);
    const t = today && parseClockTime(today.clockInText);
    const plan = t && t.hours*60+t.minutes < 1320 && departure(t.hours*60+t.minutes,result.currentGapMinutes,result.remainingWorkdayCount,mode,today.breakMinutes > 0 ? today.breakMinutes : 60);
    const progress = clamp(result.completedMinutes/result.monthlyTargetMinutes*100,0,100);
    const panel = document.createElement("div");
    panel.id = PANEL_ID;
    panel.innerHTML = `
      <div class="fh-head"><strong>勤務時間サマリー</strong><span>${month}</span></div>
      <div class="fh-row"><span>月間バランス</span><span style="color:${color}">${balance<0?"不足":balance>0?"超過":"過不足なし"}</span></div>
      <div class="fh-value" style="color:${color}">${signed}</div>
      <div class="fh-track"><div class="fh-negative"></div><div class="fh-fill" style="left:${Math.min(25,pos)}%;width:${Math.abs(pos-25)}%;background:${color}"></div><i class="fh-zero"></i><i class="fh-dot ${overflow?"fh-over":""}" style="left:${pos}%;background:${color}" title="${overflow?"表示範囲を超えています":signed}">${overflow?"!":""}</i></div>
      <div class="fh-scale"><span>−5h</span><span>0h</span><span>+45h</span></div>
      ${plan ? `<div class="fh-depart"><div class="fh-row"><strong>本日の退勤目安</strong><select aria-label="調整方法"><option value="average" ${mode==="average"?"selected":""}>均等調整</option><option value="today" ${mode==="today"?"selected":""}>本日調整</option></select></div><div class="fh-row"><b class="fh-time">${clock(plan.end)}</b><span>出勤 ${clock(t.hours*60+t.minutes)}<br>${plan.raw>1320?"22時上限 ⚠":(plan.adjustment>=0?"+":"−")+Math.abs(plan.adjustment)+"分"}</span></div>${plan.raw>1320?"<small class='fh-alert'>退勤後も不足 "+formatMinutes(Math.max(0,plan.remaining))+"</small>":""}</div>`:""}
      <div class="fh-footer"><div class="fh-row"><span>月間進捗</span><span>${formatMinutes(result.completedMinutes)} / ${formatMinutes(result.monthlyTargetMinutes)}</span></div><div class="fh-progress"><i style="width:${progress}%"></i></div><div class="fh-row"><span>${result.completedDayCount} / ${result.flexWorkdayCount}日</span><span>残り${result.remainingWorkdayCount}日</span></div></div>`;
    if (oldPanel && oldPanel.innerHTML === panel.innerHTML) return;
    if (oldPanel) oldPanel.remove();
    document.body.appendChild(panel);
    panel.querySelector("select")?.addEventListener("change",e=>{mode=e.target.value;try{localStorage.setItem(modeKey,mode)}catch{} safeRender();});
    console.table(result.debugRows);
  }

  function safeRender() {
    try {
      render();
    } catch (error) {
      console.error("[freee-time-helper] error:", error);
    }
  }

  function scheduleRender(delay = 800) {
    clearTimeout(window.__freeeTimeHelperTimer);
    window.__freeeTimeHelperTimer = setTimeout(safeRender, delay);
  }

  setTimeout(safeRender, 1500);

  // 页面更新后重刷一次，避免表格异步渲染导致取数不到
  document.addEventListener(
    "click",
    function (event) {
      const target = event.target;

      if (target && target.closest && target.closest(`#${PANEL_ID}`)) {
        return;
      }

      scheduleRender(500);
      setTimeout(safeRender, 1200);
      setTimeout(safeRender, 2500);
    },
    true
  );

  window.addEventListener("popstate", () => scheduleRender(800));
  window.addEventListener("hashchange", () => scheduleRender(800));

  // 监听 DOM 变化：适配列表刷新 / 月份切换
  const observer = new MutationObserver((mutations) => {
    const changedOutsidePanel = mutations.some((mutation) => {
      const target = mutation.target;
      return !(target && target.closest && target.closest(`#${PANEL_ID}`)) && !(mutation.type === 'childList' && [...mutation.addedNodes,...mutation.removedNodes].length > 0 && [...mutation.addedNodes,...mutation.removedNodes].every(n=>n.id===PANEL_ID));
    });

    if (changedOutsidePanel) {
      scheduleRender(1000);
    }
  });

  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true
  });
})();
