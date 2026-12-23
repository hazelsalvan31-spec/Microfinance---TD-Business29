
(function(){
  "use strict";

  /* ======================================================
     Utilities
  ====================================================== */
  const MS_DAY = 86400000;
  // Escape any data that is inserted into HTML templates. Borrower names, notes,
  // addresses, and imported JSON must always be treated as untrusted text.
  function esc(value){
    return String(value ?? "").replace(/[&<>\"']/g, ch => ({
      "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"
    })[ch]);
  }

  function peso(n){
    const v = n||0;
    return `₱${v.toLocaleString(undefined,{minimumFractionDigits:2, maximumFractionDigits:2})}`;
  }
  function pesoWhole(n){
    return peso(n);
  }
  function round2(n){
    return Math.round((n||0) * 100) / 100;
  }
  // Shared ISO-date validator used by Cash Flow and Yearly Records.
  // Keep this at top level: the validator inside validateSnapshot is intentionally local.
  function validDate(v){
    return typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) &&
      !Number.isNaN(new Date(v+"T00:00:00").getTime()) &&
      toISO(new Date(v+"T00:00:00")) === v;
  }
  function toISO(d){
    if(typeof d === "string") return d;
    // Use local calendar components, never toISOString() — that converts to UTC first,
    // which silently shifts the date backward by a day for any positive UTC-offset
    // timezone (e.g. the Philippines, UTC+8) whenever a Date sits at local midnight.
    const y = d.getFullYear();
    const m = String(d.getMonth()+1).padStart(2,"0");
    const day = String(d.getDate()).padStart(2,"0");
    return `${y}-${m}-${day}`;
  }
  function fmtDate(d){
    const dt = typeof d === "string" ? new Date(d+"T00:00:00") : d;
    return dt.toLocaleDateString("en-US",{month:"short", day:"numeric", year:"numeric"});
  }
  function addDays(dateStr, n){
    const d = new Date(dateStr+"T00:00:00");
    d.setDate(d.getDate()+n);
    return d;
  }
  function isWeekend(date){
    const day = date.getDay(); // 0 = Sunday, 6 = Saturday
    return day === 0 || day === 6;
  }
  function addBusinessDays(dateStr, n){
    const d = new Date(dateStr+"T00:00:00");
    let counted = 0;
    while(counted < n){
      d.setDate(d.getDate()+1);
      if(!isWeekend(d)) counted++;
    }
    return d;
  }
  function addCycles(dateStr, cycleDays, n, excludeWeekends){
    // Daily cycles with weekends excluded: count only business days (Mon–Fri), so a
    // "60-day" term actually spans about 12 calendar weeks instead of 60 straight days.
    if(cycleDays === 1 && excludeWeekends){
      return addBusinessDays(dateStr, n);
    }
    // Monthly cycles anchor to the same day-of-month each time (e.g. the 7th of every
    // month) instead of drifting from a flat 30-day add. Daily/weekly cycles are exact
    // day counts, so they use a plain day add.
    if(cycleDays === 30){
      const d = new Date(dateStr+"T00:00:00");
      const day = d.getDate();
      const target = new Date(d.getFullYear(), d.getMonth()+n, 1);
      const daysInTargetMonth = new Date(target.getFullYear(), target.getMonth()+1, 0).getDate();
      target.setDate(Math.min(day, daysInTargetMonth));
      return target;
    }
    return addDays(dateStr, n*cycleDays);
  }
  function daysBetween(dateStr, other){
    const d1 = new Date(dateStr+"T00:00:00");
    const d2 = other instanceof Date ? other : new Date(other+"T00:00:00");
    return Math.floor((d2 - d1) / MS_DAY);
  }
  function today(){
    return new Date();
  }
  function todayISO(){
    return toISO(today());
  }
  let toastTimer;
  function toast(msg){
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(()=>el.classList.remove("show"), 2800);
  }
  function initials(name){
    return name.split(" ").map(w=>w[0]).filter(Boolean).join("").slice(0,2).toUpperCase();
  }

  /* ======================================================
     Data model
  ====================================================== */
  let borrowerSeq = 100;
  let loanSeq = 0;

  let business = {
    capitalLog:[],
    withdrawalLog:[],
    backupSnapshot:null,
  };

  let borrowers = [];

  // helper to build a disbursed date N days before today
  function daysAgo(n){ return toISO(new Date(Date.now() - n*MS_DAY)); }

  let loans = [];
  // Each calendar year is an independent record book. New years start empty with zero cash.
  let currentYearBook = String(new Date().getFullYear());
  let yearBooks = {};

  /* ======================================================
     Loan math engine — flat / diminishing / flexible
  ====================================================== */
  // Flat-rate loans accrue interest monthly, independently of how often the borrower pays.
  // Daily collections are business-day only; weekly and monthly collections use calendar dates.
  function collectionFrequencyLabel(cycleDays){
    const days = Number(cycleDays);
    if(days === 0) return "Flexible (anytime)";
    if(days === 1) return "Daily";
    if(days === 7) return "Weekly";
    if(days === 30) return "Monthly";
    return `${days}-day`;
  }
  function flatInstallmentDates(loan){
    const start = loan.disbursedDate;
    const frequency = Number(loan.cycleDays); // 0=flexible, 1=daily, 7=weekly, 30=monthly
    const termDays = Math.max(1, Number(loan.term) || 30);
    // For weekday-only daily flat loans, the term is measured in collection days,
    // not calendar days. This makes 20 business-day collections equal one interest month.
    const end = frequency === 1 && loan.excludeWeekends
      ? addBusinessDays(start, termDays)
      : addDays(start, termDays);
    const dates = [];
    if(frequency === 0) return [toISO(end)];
    if(frequency === 1){
      let d = new Date(start + "T00:00:00");
      while(d < end){
        d.setDate(d.getDate()+1);
        if(d <= end && !isWeekend(d)) dates.push(toISO(d));
        if(dates.length > 1000) break;
      }
    } else {
      let i = 1;
      while(i <= 500){
        const d = addCycles(start, frequency, i, false);
        if(d > end) break;
        // Flat-rate installments are never scheduled on Saturday or Sunday.
        while(isWeekend(d)) d.setDate(d.getDate()+1);
        dates.push(toISO(d));
        i++;
      }
    }
    if(!dates.length) dates.push(toISO(end));
    return dates;
  }
  function flatInterestMonths(term, cycleDays, excludeWeekends){
    // Daily weekday-only flat loans use a 20-business-day interest month.
    // Other flat terms retain the existing 30-day month convention.
    const daysPerInterestMonth = Number(cycleDays) === 1 && excludeWeekends ? 20 : 30;
    return Math.max(1, Math.ceil(Number(term || daysPerInterestMonth) / daysPerInterestMonth));
  }
  function totalCyclesFor(loan){
    if(!loan.term) return null; // open-ended (flexible with no fixed term)
    if(loan.type === "flat") return flatInstallmentDates(loan).length;
    return Math.max(1, Math.ceil(loan.term / loan.cycleDays));
  }
  function cyclesElapsedFor(loan, asOf){
    const ref = asOf || today();
    if(loan.type === "flat") return flatInstallmentDates(loan).filter(d=>new Date(d+"T00:00:00") <= ref).length;
    const totalCycles = totalCyclesFor(loan);
    let n = 0;
    while(true){
      if(totalCycles && n >= totalCycles) break;
      const due = addCycles(loan.disbursedDate, loan.cycleDays, n+1, loan.excludeWeekends);
      if(due > ref) break;
      n++;
      if(n > 5000) break;
    }
    return n;
  }

  // Which cycle a given date falls into — used to stop two payments being logged for the
  // same due cycle (e.g. two separate entries both meant for "the April payment").
  function cycleIndexForDate(loan, dateStr){
    if(loan.type === "flat"){
      const dates = flatInstallmentDates(loan);
      const idx = dates.findIndex(d=>dateStr <= d);
      return idx < 0 ? dates.length : idx + 1;
    }
    let n = 1;
    while(true){
      const boundary = toISO(addCycles(loan.disbursedDate, loan.cycleDays, n, loan.excludeWeekends));
      if(dateStr <= boundary) return n;
      n++;
      if(n > 5000) return n;
    }
  }
  function findDuplicateCyclePayment(loan, dateStr, excludeIndex){
    const targetCycle = cycleIndexForDate(loan, dateStr);
    return loan.ledger.find((e,idx)=>
      e.type === "payment" && idx !== excludeIndex && cycleIndexForDate(loan, e.date) === targetCycle
    );
  }

  function computeLoanState(loan, asOf){
    const asOfBoundary = toISO(asOf || today());
    const totalPaid = loan.ledger
      .filter(e=>e.type==="payment" && e.date <= asOfBoundary)
      .reduce((s,e)=>s+e.amount,0);
    const totalCycles = totalCyclesFor(loan); // null = open-ended
    const cyclesElapsed = cyclesElapsedFor(loan, asOf);

    let schedule = [];
    let balance = 0, interestPaid = 0, principalPaid = 0, totalInterest = 0, principalBase = null;
    let manualOverride = null;
    // Track whether the upcoming cycle's interest has been paid in advance.
    // Declare before the open-ended-loan simulation uses it to avoid a TDZ error.
    let nextCycleInterestPaidInAdvance = false;

    if(loan.type === "flat"){
      const installmentDates = flatInstallmentDates(loan);
      const interestMonths = flatInterestMonths(loan.term, loan.cycleDays, loan.excludeWeekends);
      totalInterest = loan.principal * (loan.rate/100) * interestMonths;
      const totalOwed = loan.principal + totalInterest;
      // Allocate payments to accrued installment interest first, then to principal.
      // This preserves the fixed agreed flat interest and prevents a later payment
      // from being treated as principal while an installment's interest is still unpaid.
      const perCycleInterest = totalInterest / Math.max(1, totalCycles);
      const perCyclePrincipal = loan.principal / Math.max(1, totalCycles);
      const perCycleTotal = perCyclePrincipal + perCycleInterest;
      let remainingInterest = totalInterest;
      let remainingPrincipal = loan.principal;
      let unassignedPayments = loan.ledger
        .filter(e=>e.type==="payment" && e.date <= asOfBoundary)
        .slice()
        .sort((a,b)=>a.date.localeCompare(b.date));
      let paymentPool = 0;
      let paymentCursor = 0;
      // Payments with a selected installment are applied to that installment;
      // otherwise they are applied chronologically to the earliest unpaid due.
      const paymentAllocations = new Map();
      for (const e of unassignedPayments) {
        let pool = e.amount;
        const eligibleCycles = e.installmentDate
          ? installmentDates.map((d,i)=>({d,i})).filter(x=>x.d===e.installmentDate).map(x=>x.i)
          : installmentDates.map((d,i)=>i).filter(i=>installmentDates[i] >= e.date);
        const cycleIdx = eligibleCycles.length ? eligibleCycles[0] : Math.max(0, installmentDates.length-1);
        const interestPart = Math.min(remainingInterest, pool);
        remainingInterest -= interestPart; pool -= interestPart;
        const principalPart = Math.min(remainingPrincipal, pool);
        remainingPrincipal -= principalPart;
        paymentAllocations.set(e, {interest:interestPart, principal:principalPart, cycleIdx});
      }
      interestPaid = totalInterest - remainingInterest;
      principalPaid = loan.principal - remainingPrincipal;
      balance = Math.max(0, remainingInterest + remainingPrincipal);
      let prevBoundary = toISO(addDays(loan.disbursedDate, -1)); // includes the disbursement date
      for(let i=1;i<=cyclesElapsed;i++){
        const cycleDate = installmentDates[i-1];
        const paymentsThisCycle = loan.ledger
          .filter(e=>e.type==="payment" && e.date <= asOfBoundary && (
            e.installmentDate ? e.installmentDate === cycleDate : (e.date > prevBoundary && e.date <= cycleDate)
          ))
          .reduce((s,e)=>s+e.amount, 0);
        schedule.push({
          cycle:i,
          date:cycleDate,
          principal:perCyclePrincipal,
          interest:perCycleInterest,
          totalDue:perCycleTotal,
          unpaid:Math.max(0, perCycleTotal - paymentsThisCycle),
          rolled:0,
          balanceAfter:Math.max(0, loan.principal - perCyclePrincipal*i)
        });
        prevBoundary = cycleDate;
      }
      const flatAdjustments = loan.ledger.filter(e=>e.type==="adjustment" && e.date <= asOfBoundary).sort((a,b)=>a.date.localeCompare(b.date));
      if(flatAdjustments.length){
        manualOverride = flatAdjustments[flatAdjustments.length-1];
        balance = manualOverride.amount;
      }
    } else {
      // Diminishing or flexible — a chronological, date-anchored simulation.
      // A payment or adjustment only affects the cycle it actually falls in, and everything
      // after it. Cycles that already completed before that date never get rewritten.
      const isFlexible = loan.type === "flexible";
      let bal = loan.principal;
      let arrears = 0; // unpaid interest that does NOT compound (diminishing only)
      let prevBoundary = toISO(addDays(loan.disbursedDate, -1)); // inclusive of the disbursement date itself

      for(let i=1;i<=cyclesElapsed;i++){
        const cycleDate = toISO(addCycles(loan.disbursedDate, loan.cycleDays, i, loan.excludeWeekends));
        const interest = bal * (loan.rate/100);
        totalInterest += interest;

        const paymentsThisCycle = loan.ledger
          .filter(e=>e.type==="payment" && e.date > prevBoundary && e.date <= cycleDate && e.date <= asOfBoundary)
          .reduce((s,e)=>s+e.amount, 0);

        let pool = paymentsThisCycle;
        const appliedToArrears = isFlexible ? 0 : Math.min(arrears, pool);
        arrears -= appliedToArrears; pool -= appliedToArrears;

        const appliedInt = Math.min(interest, pool);
        interestPaid += appliedInt; pool -= appliedInt;
        const unpaid = interest - appliedInt;

        let rolled = 0;
        if(isFlexible){
          if(unpaid > 0.005){ bal += unpaid; rolled = unpaid; }
        } else {
          arrears += Math.max(0, unpaid);
        }

        const appliedPrin = Math.min(bal, pool);
        principalPaid += Math.min(appliedPrin, loan.principal - Math.min(principalPaid, loan.principal));
        bal -= appliedPrin;

        // an adjustment dated within this cycle's window overrides the balance right here —
        // it never reaches back into earlier, already-completed cycles.
        const adjInWindow = loan.ledger
          .filter(e=>e.type==="adjustment" && e.date > prevBoundary && e.date <= cycleDate && e.date <= asOfBoundary)
          .sort((a,b)=>a.date.localeCompare(b.date));
        if(adjInWindow.length){
          bal = adjInWindow[adjInWindow.length-1].amount;
          arrears = 0;
          manualOverride = adjInWindow[adjInWindow.length-1];
        }

        schedule.push({cycle:i, date:cycleDate, interest, unpaid:Math.max(0,unpaid), rolled, balanceAfter:Math.max(0,bal)+arrears});
        prevBoundary = cycleDate;
      }

      // payments/adjustments dated after the last completed cycle, up to today
      const asOfISO = asOfBoundary;
      const trailingPayments = loan.ledger
        .filter(e=>e.type==="payment" && e.date > prevBoundary && e.date <= asOfISO)
        .reduce((s,e)=>s+e.amount, 0);
      nextCycleInterestPaidInAdvance = false;
      if(trailingPayments > 0){
        let pool = trailingPayments;
        const appliedToArrears = isFlexible ? 0 : Math.min(arrears, pool);
        arrears -= appliedToArrears; pool -= appliedToArrears;
        // A payment made before the next cycle is due is first credited to that
        // upcoming cycle's interest for both diminishing and flexible loans.
        // Flexible loans compound any unpaid portion; diminishing loans do not.
        const upcomingInterest = bal * (loan.rate/100);
        const appliedUpcomingInterest = Math.min(upcomingInterest, pool);
        interestPaid += appliedUpcomingInterest;
        pool -= appliedUpcomingInterest;
        const unpaidUpcomingInterest = Math.max(0, upcomingInterest-appliedUpcomingInterest);
        if(isFlexible && unpaidUpcomingInterest > 0.005){
          bal += unpaidUpcomingInterest;
        } else if(unpaidUpcomingInterest <= 0.005){
          nextCycleInterestPaidInAdvance = true;
        }
        const appliedPrin = Math.min(bal, pool);
        principalPaid += Math.min(appliedPrin, loan.principal - Math.min(principalPaid, loan.principal));
        bal -= appliedPrin;
      }
      const trailingAdj = loan.ledger
        .filter(e=>e.type==="adjustment" && e.date > prevBoundary && e.date <= asOfISO)
        .sort((a,b)=>a.date.localeCompare(b.date));
      if(trailingAdj.length){
        bal = trailingAdj[trailingAdj.length-1].amount;
        arrears = 0;
        manualOverride = trailingAdj[trailingAdj.length-1];
      }

      balance = Math.max(0, bal) + arrears;
      principalBase = Math.max(0, bal);
    }

    let dueDate, isOverdue, daysLate;
    if(loan.term){
      // fixed-term loan: overdue once the whole term has passed with a balance remaining
      dueDate = addDays(loan.disbursedDate, loan.term);
      isOverdue = balance > 0.5 && dueDate < today();
      daysLate = isOverdue ? Math.max(0, daysBetween(toISO(dueDate), today())) : 0;
    } else {
      // open-ended (diminishing or flexible with no fixed term): "due" tracks the next cycle boundary
      dueDate = addCycles(loan.disbursedDate, loan.cycleDays, cyclesElapsed+1, loan.excludeWeekends);
      if(typeof nextCycleInterestPaidInAdvance !== "undefined" && nextCycleInterestPaidInAdvance){
        // If the upcoming cycle's interest has already been fully paid in advance,
        // move the next due date forward one full cycle for both diminishing and
        // flexible open-ended loans.
        dueDate = addCycles(loan.disbursedDate, loan.cycleDays, cyclesElapsed+2, loan.excludeWeekends);
      }
      const lastCycle = schedule[schedule.length-1];
      isOverdue = balance > 0.5 && !!lastCycle && lastCycle.unpaid > 0.5;
      daysLate = isOverdue ? Math.max(0, daysBetween(toISO(addCycles(loan.disbursedDate, loan.cycleDays, cyclesElapsed, loan.excludeWeekends)), today())) : 0;
    }

    // Report collected interest as total payments less the capital actually collected.
    // This includes advance payments already allocated to upcoming-cycle interest.
    interestPaid = Math.max(0, totalPaid - principalPaid);
    return {
      balance: round2(balance),
      interestPaid: round2(interestPaid),
      principalPaid: round2(principalPaid),
      totalInterest: round2(totalInterest),
      totalPaid, cyclesElapsed, totalCycles, schedule, manualOverride, principalBase,
      dueDate, isOverdue, daysLate,
      status: balance <= 0.5 ? "paid" : (isOverdue ? "overdue" : (daysBetween(todayISO(), toISO(dueDate)) <= 3 ? "due" : "on-track")),
    };
  }

  // Isolates one specific payment's effect — how much of it went to interest vs. capital,
  // and the balance right after — by comparing the loan's state with and without that
  // single ledger entry. This stays accurate even when several payments share a date.
  //
  // Both the interest/capital split AND the balance are anchored to the END of the
  // payment's own cycle (not "today" and not the raw payment date), so they're a stable,
  // internally-consistent fact about the loan. A payment dated a day or two before its
  // cycle's actual boundary would otherwise show a "balance after" that hasn't caught up
  // with that cycle's own interest yet — which is exactly what caused the mismatch between
  // a ledger row and the loan's real current balance.
  function computePaymentImpact(loan, entryIndex){
    const entry = loan.ledger[entryIndex];
    const cycleNum = cycleIndexForDate(loan, entry.date);
    const cycleBoundary = addCycles(loan.disbursedDate, loan.cycleDays, cycleNum, loan.excludeWeekends);
    // Settle as of whichever comes first: this payment's cycle boundary, or today. That
    // way a cycle that has genuinely already elapsed always gets its final, settled state
    // (matching the loan's overall totals), but a cycle that hasn't happened yet in real
    // time is left as a provisional read — which is honest, since its interest isn't final.
    const settledAsOf = toISO(cycleBoundary) < todayISO() ? cycleBoundary : today();

    const loanWithout = {...loan, ledger: loan.ledger.filter((e,i)=>i!==entryIndex)};
    const withSettled = computeLoanState(loan, settledAsOf);
    const withoutSettled = computeLoanState(loanWithout, settledAsOf);

    return {
      interestApplied: Math.max(0, withSettled.interestPaid - withoutSettled.interestPaid),
      capitalApplied: Math.max(0, withSettled.principalPaid - withoutSettled.principalPaid),
      balanceAfter: withSettled.balance,
    };
  }

  function statusLabel(st){
    if(st.status === "paid") return "Fully paid";
    if(st.status === "overdue") return `${st.daysLate} days late`;
    if(st.status === "due") return "Due soon";
    return "On track";
  }

  function typeLabel(t){
    return t === "flat" ? "Flat rate" : t === "diminishing" ? "Legacy diminishing" : "Flexible";
  }
  function typeHint(t){
    if(t === "flat") return "Fixed interest is calculated from the original principal for the full agreed term. The borrower may pay any amount at any time, but must clear the remaining balance by the maturity date.";
    if(t === "diminishing") return "Interest is charged on the remaining balance each cycle, so it shrinks as the principal is paid down. There's no fixed term — it runs until the actual payments clear it, and unpaid interest does not compound.";
    return "Compounding, open-ended: any unpaid interest at the end of a cycle rolls into the principal and earns interest going forward. There's no fixed term — it runs until the actual payments clear it.";
  }

  /* ======================================================
     Aggregates
  ====================================================== */
  function totalCapital(){ return business.capitalLog.reduce((s,c)=>s+c.amount,0); }
  function totalWithdrawn(){ return business.withdrawalLog.reduce((s,w)=>s+w.amount,0); }

  function aggregate(){
    let totalLent=0, totalOutstanding=0, totalCollected=0, totalInterestPaid=0, totalPrincipalPaid=0, overdueCount=0;
    loans.forEach(loan=>{
      const st = computeLoanState(loan);
      totalLent += loan.principal;
      totalOutstanding += st.balance;
      totalCollected += st.totalPaid;
      totalInterestPaid += st.interestPaid;
      totalPrincipalPaid += st.principalPaid;
      if(st.status === "overdue") overdueCount++;
    });
    const capital = totalCapital();
    const cashAvailable = capital - totalLent + totalCollected - totalWithdrawn();
    const profitEarned = totalInterestPaid;
    return {totalLent, totalOutstanding, totalCollected, cashAvailable, profitEarned, overdueCount, capital};
  }

  function borrowerById(id){ return borrowers.find(b=>b.id===id); }
  function loanById(id){ return loans.find(l=>l.loanId===id); }

  /* ======================================================
     Navigation
  ====================================================== */
  const pages = [
    {id:"dashboard", label:"Dashboard", ic:"🌱"},
    {id:"borrowers", label:"Borrowers", ic:"👥"},
    {id:"loans", label:"Active Loans", ic:"📄"},
    {id:"archive", label:"Completed / Archive", ic:"📦"},
    {id:"payments", label:"Payments", ic:"💳"},
    {id:"cashflow", label:"Cash Flow", ic:"📈"},
    {id:"yearly", label:"Yearly Records", ic:"🗓️"},
    {id:"summary", label:"Summary", ic:"📋"},
    {id:"calculator", label:"Calculator", ic:"🧮"},
  ];
  const tabsEl = document.getElementById("tabs");
  pages.forEach(p=>{
    const b = document.createElement("button");
    b.className = "tab-btn" + (p.id==="dashboard" ? " active" : "");
    b.dataset.nav = p.id;
    b.innerHTML = `<span class="ic">${p.ic}</span><span>${p.label}</span>`;
    tabsEl.appendChild(b);
  });

  let navigationStack = [];
  let currentView = "dashboard";
  function goTo(id, options={}){
    if(!document.getElementById("view-"+id)) return;
    if(!options.fromBack && id !== currentView){
      navigationStack.push(currentView);
      if(navigationStack.length > 40) navigationStack.shift();
    }
    currentView = id;
    document.querySelectorAll(".view").forEach(v=>v.classList.remove("active"));
    document.getElementById("view-"+id).classList.add("active");
    document.querySelectorAll(".tab-btn").forEach(t=>t.classList.toggle("active", t.dataset.nav===id));
    window.scrollTo({top:0, behavior:"instant"});
    renderAll();
  }
  function goBackSection(){
    const previous = navigationStack.pop();
    goTo(previous || "dashboard", {fromBack:true});
  }
  document.querySelectorAll("[data-section-back]").forEach(btn=>btn.addEventListener("click", goBackSection));

  // Give every modal/form a consistent Back control. It closes the current overlay
  // and returns to the section that opened it without discarding entered data silently.
  const modalCloseButtons = {
    "add-borrower-backdrop":"add-borrower-cancel",
    "borrower-stmt-backdrop":"borrower-stmt-close",
    "add-loan-backdrop":"add-loan-cancel",
    "backtrack-backdrop":"backtrack-close",
    "add-capital-backdrop":"add-capital-cancel",
    "withdraw-backdrop":"withdraw-cancel",
    "edit-payment-backdrop":"edit-payment-cancel",
    "capital-history-backdrop":"capital-history-close",
    "withdrawal-history-backdrop":"withdrawal-history-close",
    "password-backdrop":"password-cancel",
    "restore-backdrop":"restore-cancel"
  };
  Object.entries(modalCloseButtons).forEach(([backdropId, closeId])=>{
    const backdrop = document.getElementById(backdropId);
    const modal = backdrop?.querySelector(".modal");
    if(!modal) return;
    const bar = document.createElement("div");
    bar.className = "modal-backbar no-print";
    const back = document.createElement("button");
    back.type = "button";
    back.className = "modal-back-btn";
    back.textContent = "← Back";
    back.setAttribute("aria-label", "Go back and close this form");
    back.addEventListener("click", ()=>document.getElementById(closeId)?.click());
    bar.appendChild(back);
    modal.insertBefore(bar, modal.firstChild);
  });

  function emptyYearBook(){
    return {business:{capitalLog:[],withdrawalLog:[],backupSnapshot:null},borrowers:[],loans:[],borrowerSeq:100,loanSeq:0};
  }
  function currentSnapshotObject(){
    return {business:{...business, backupSnapshot:null},borrowers,loans,borrowerSeq,loanSeq};
  }
  function loadYearBook(year){
    const d = yearBooks[year] || emptyYearBook();
    currentYearBook = String(year);
    business = {...d.business, backupSnapshot:null};
    borrowers = d.borrowers || []; loans = d.loans || [];
    borrowerSeq = Number(d.borrowerSeq || 100); loanSeq = Number(d.loanSeq || 0);
    renderYearBookSelector();
    renderAll();
  }
  function createYearBookWithRollover(sourceYear, targetYear){
    const source = yearBooks[sourceYear] || currentSnapshotObject();
    const cutoff = `${sourceYear}-12-31`;
    const carriedLoans = [];
    const carriedBorrowerIds = new Set();
    (source.loans || []).forEach(original=>{
      if(!validDate(original.disbursedDate) || original.disbursedDate > cutoff) return;
      const loan = {...original, ledger:(original.ledger || []).filter(entry=>validDate(entry.date) && entry.date <= cutoff).map(entry=>({...entry}))};
      const stateAtYearEnd = computeLoanState(loan, cutoff);
      if(stateAtYearEnd.balance > 0.5){
        delete loan.archived;
        delete loan.archivedAt;
        loan.carriedFromYear = String(sourceYear);
        carriedLoans.push(loan);
        carriedBorrowerIds.add(loan.borrowerId);
      }
    });
    const carriedBorrowers = (source.borrowers || []).filter(b=>carriedBorrowerIds.has(b.id)).map(b=>({...b}));
    yearBooks[targetYear] = {
      ...emptyYearBook(),
      borrowers:carriedBorrowers,
      loans:carriedLoans,
      borrowerSeq:Number(source.borrowerSeq || 100),
      loanSeq:Number(source.loanSeq || 0)
    };
  }
  function renderYearBookSelector(){
    const sel = document.getElementById("yearbook-select");
    if(!sel) return;
    const years = [...new Set([...Object.keys(yearBooks), currentYearBook])].sort();
    const nextYear = String(Math.max(...years.map(Number), Number(currentYearBook))+1);
    const options = years.map(y=>`<option value="${esc(y)}">${esc(y)}</option>`).join("");
    sel.innerHTML = options + `<option value="${esc(nextYear)}">＋ ${esc(nextYear)} (new)</option>`;
    sel.value = currentYearBook;
  }
  document.getElementById("yearbook-select").addEventListener("change", e=>{
    const selectedYear = e.target.value;
    if(storageLoadFailed){ toast("Cannot switch records until a valid backup is loaded."); renderYearBookSelector(); return; }
    saveData();
    if(!yearBooks[selectedYear]){
      const priorCalendarYear = String(Number(selectedYear)-1);
      const sourceYear = yearBooks[priorCalendarYear] ? priorCalendarYear : currentYearBook;
      if(Number(selectedYear) <= Number(sourceYear)){
        toast("Select an existing year or the next year."); renderYearBookSelector(); return;
      }
      const source = yearBooks[sourceYear] || currentSnapshotObject();
      const cutoff = `${sourceYear}-12-31`;
      const carriedCount = (source.loans || []).filter(l=>validDate(l.disbursedDate) && l.disbursedDate <= cutoff &&
        computeLoanState({...l,ledger:(l.ledger||[]).filter(entry=>validDate(entry.date)&&entry.date<=cutoff)},cutoff).balance > 0.5).length;
      if(!window.confirm(`Create ${selectedYear} records? The year starts with ₱0.00 cash and no capital or withdrawals. ${carriedCount} unpaid loan(s), with their borrower details and payment history through ${cutoff}, will carry forward.`)){
        renderYearBookSelector(); return;
      }
      createYearBookWithRollover(sourceYear, selectedYear);
      loadYearBook(selectedYear);
      toast(`${selectedYear} created. Unpaid loans carried forward; opening cash is ₱0.00.`);
      return;
    }
    loadYearBook(selectedYear);
    toast(`Now viewing ${currentYearBook} records`);
  });
  document.body.addEventListener("click",(e)=>{
    const t = e.target.closest("[data-nav]");
    if(t){ goTo(t.dataset.nav); }
  });

  /* ======================================================
     Render: Dashboard
  ====================================================== */
  function renderDashboard(){
    const ag = aggregate();
    document.getElementById("st-capital").textContent = peso(ag.capital);
    document.getElementById("st-cash").textContent = peso(ag.cashAvailable);
    document.getElementById("st-profit").textContent = peso(ag.profitEarned);
    document.getElementById("st-outstanding").textContent = peso(ag.totalOutstanding);
    document.getElementById("st-lent").textContent = peso(ag.totalLent);
    document.getElementById("st-overdue").textContent = ag.overdueCount;
    document.getElementById("st-collected").textContent = peso(ag.totalCollected);

    // upcoming (due within next 7 days, not yet overdue)
    const upcoming = [];
    loans.forEach(loan=>{
      const st = computeLoanState(loan);
      if(st.balance <= 0.5) return;
      const daysUntilDue = daysBetween(todayISO(), toISO(st.dueDate));
      if(daysUntilDue >= 0 && daysUntilDue <= 7){
        const b = borrowerById(loan.borrowerId);
        upcoming.push({loan, st, borrower:b, daysUntilDue});
      }
    });
    upcoming.sort((a,b)=>a.daysUntilDue-b.daysUntilDue);
    const upEl = document.getElementById("db-upcoming");
    upEl.innerHTML = upcoming.length ? upcoming.map(u=>`
      <div class="list-row">
        <div>
          <div class="row-title">${esc(u.borrower ? u.borrower.name : "—")}</div>
          <div class="row-sub">${esc(u.loan.loanId)} · ${peso(u.st.balance)} due · ${u.daysUntilDue===0?"Today":u.daysUntilDue+" day"+(u.daysUntilDue===1?"":"s")}</div>
        </div>
        <span class="tag due">Due soon</span>
      </div>`).join("") : `<div class="empty-note">No upcoming dues — nice and tidy!</div>`;

    // needs follow-up (overdue)
    const followup = [];
    loans.forEach(loan=>{
      const st = computeLoanState(loan);
      if(st.status === "overdue"){
        const b = borrowerById(loan.borrowerId);
        followup.push({loan, st, borrower:b});
      }
    });
    followup.sort((a,b)=>b.st.daysLate - a.st.daysLate);
    const fuEl = document.getElementById("db-followup");
    fuEl.innerHTML = followup.length ? followup.map(f=>`
      <div class="list-row">
        <div>
          <div class="row-title">${esc(f.borrower ? f.borrower.name : "—")}</div>
          <div class="row-sub">${esc(f.loan.loanId)} · ${peso(f.st.balance)} due · ${f.st.daysLate} days late</div>
        </div>
        <button class="follow-btn" data-nav="borrowers">📞 Follow up</button>
      </div>`).join("") : `<div class="empty-note">Nothing needs follow-up right now.</div>`;
  }

  /* ======================================================
     Search and long-list helpers
  ====================================================== */
  function applyListSearch(searchId, listId){
    const input = document.getElementById(searchId);
    const list = document.getElementById(listId);
    if(!input || !list) return;
    const q = input.value.trim().toLocaleLowerCase();
    let shown = 0;
    [...list.children].forEach(row=>{
      const match = !q || row.textContent.toLocaleLowerCase().includes(q);
      row.hidden = !match;
      if(match && !row.classList.contains("empty-state")) shown++;
    });
    const noMatchId = searchId + "-no-match";
    let noMatch = document.getElementById(noMatchId);
    if(q && shown===0 && ![...list.children].some(x=>x.classList.contains("empty-state"))){
      if(!noMatch){ noMatch=document.createElement("div"); noMatch.id=noMatchId; noMatch.className="empty-state"; noMatch.textContent="No matching records found."; list.appendChild(noMatch); }
      noMatch.hidden=false;
    } else if(noMatch) noMatch.hidden=true;
  }
  function applyAllSearches(){
    [["borrowers-search","borrowers-list"],["loans-search","loans-list"],["archive-search","archived-loans-list"],["payments-search","payments-list"],["cashflow-search","cashflow-body"]].forEach(([a,b])=>applyListSearch(a,b));
  }
  ["borrowers-search","loans-search","archive-search","payments-search","cashflow-search"].forEach(id=>{
    const input=document.getElementById(id);
    if(input) input.addEventListener("input", applyAllSearches);
  });
  document.getElementById("cashflow-period").addEventListener("change", ()=>renderCashflow());
  document.getElementById("cashflow-period-value").addEventListener("change", ()=>renderCashflow());

  /* ======================================================
     Render: Borrowers
  ====================================================== */
  function renderBorrowers(){
    const el = document.getElementById("borrowers-list");
    if(!borrowers.length){
      el.innerHTML = `<div class="empty-state">No borrower accounts yet. Add one to get started.</div>`;
    } else {
      el.innerHTML = borrowers.map((b,i)=>{
        const bLoans = loans.filter(l=>l.borrowerId===b.id);
        const states = bLoans.map(l=>computeLoanState(l));
        const outstanding = states.reduce((s,st)=>s+st.balance,0);
        const worst = states.some(st=>st.status==="overdue") ? "overdue"
          : states.some(st=>st.status==="due") ? "due"
          : states.every(st=>st.status==="paid") && states.length ? "paid"
          : states.length ? "on-track" : "pending";
        const worstLabel = worst==="overdue" ? "Overdue" : worst==="due" ? "Due soon" : worst==="paid" ? "Fully paid" : worst==="pending" ? "No loans" : "On track";
        return `
        <div class="list-row" style="cursor:pointer;" data-borrower-index="${i}">
          <div style="display:flex; align-items:center; gap:12px;">
            <div style="width:34px;height:34px;border-radius:50%;background:var(--lavender-bg);color:var(--lavender-ink);display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;">${esc(initials(b.name))}</div>
            <div>
              <div class="row-title">${esc(b.name)}</div>
              <div class="row-sub">${esc(b.id)} · ${esc(b.branch)} · ${esc(b.phone||"")} · ${esc(b.address||"")}</div>
            </div>
          </div>
          <div style="text-align:right;">
            <div class="row-amount">${outstanding>0 ? peso(outstanding)+" left" : "No balance"}</div>
            <span class="tag ${esc(worst)}">${worstLabel}</span>
          </div>
        </div>`;
      }).join("");
      el.querySelectorAll("[data-borrower-index]").forEach(row=>{
        row.addEventListener("click", ()=>openBorrowerStatement(parseInt(row.dataset.borrowerIndex,10)));
      });
    }
    populateSelect("nl-borrower", borrowers.map(b=>({value:b.id, label:`${b.name} — ${b.id}`})), "Select borrower");
  }

  function populateSelect(id, options, placeholder){
    const sel = document.getElementById(id);
    if(!sel) return;
    const current = sel.value;
    sel.innerHTML = (placeholder ? `<option value="">${placeholder}</option>` : "") +
      options.map(o=>`<option value="${esc(o.value)}">${esc(o.label)}</option>`).join("");
    if(current && options.some(o=>o.value===current)) sel.value = current;
  }

  /* ======================================================
     Render: Loans
  ====================================================== */
  function renderLoans(){
    const el = document.getElementById("loans-list");
    const activeLoans = loans.filter(l=>!l.archived);
    const archivedLoans = loans.filter(l=>l.archived);
    if(!activeLoans.length){
      el.innerHTML = `<div class="empty-state">No active loans. View completed loans in the Completed / Archive section.</div>`;
    } else {
      const sortMode = document.getElementById("loans-sort")?.value || "id";
      const sorted = [...activeLoans].sort((a,b)=>{
        if(sortMode === "borrower"){
          const an = (borrowerById(a.borrowerId)?.name || "").toLocaleLowerCase();
          const bn = (borrowerById(b.borrowerId)?.name || "").toLocaleLowerCase();
          return an.localeCompare(bn) || a.loanId.localeCompare(b.loanId);
        }
        return a.loanId.localeCompare(b.loanId);
      });
      el.innerHTML = sorted.map(loan=>{
        const b = borrowerById(loan.borrowerId);
        const st = computeLoanState(loan);
        return `
        <div class="list-row">
          <div>
            <div class="row-title">${esc(loan.loanId)} · ${esc(b ? b.name : "—")}</div>
            <div class="row-sub">Disbursed ${fmtDate(loan.disbursedDate)} · ${peso(loan.principal)} · <span class="tag ${esc(loan.type)}" style="margin-left:2px;">${typeLabel(loan.type)}</span></div>
          </div>
          <div style="display:flex; align-items:center; gap:6px;">
            <div style="text-align:right; margin-right:4px;">
              <div class="row-amount">${peso(st.balance)}</div>
              <span class="tag ${esc(st.status)}">${statusLabel(st)}</span>
            </div>
            <button class="fire-btn" title="Backtrack this loan" data-backtrack="${esc(loan.loanId)}">🔥</button>
            <button class="fire-btn" title="Print loan agreement" data-loan-agreement="${esc(loan.loanId)}">📝</button>
            <button class="fire-btn" title="Edit loan" data-loan-edit="${esc(loan.loanId)}">✏️</button>
            <button class="fire-btn" title="Delete loan" data-loan-delete="${esc(loan.loanId)}">🗑️</button>
          </div>
        </div>`;
      }).join("");
      el.querySelectorAll("[data-backtrack]").forEach(btn=>{
        btn.addEventListener("click", (e)=>{ e.stopPropagation(); openBacktrack(btn.dataset.backtrack); });
      });
      el.querySelectorAll("[data-loan-agreement]").forEach(btn=>{
        btn.addEventListener("click", (e)=>{ e.stopPropagation(); printLoanAgreement(btn.dataset.loanAgreement); });
      });
      el.querySelectorAll("[data-loan-edit]").forEach(btn=>{
        btn.addEventListener("click", (e)=>{ e.stopPropagation(); openLoanForm(btn.dataset.loanEdit); });
      });
      el.querySelectorAll("[data-loan-delete]").forEach(btn=>{
        btn.addEventListener("click", (e)=>{
          e.stopPropagation();
          const loan = loanById(btn.dataset.loanDelete);
          if(!loan) return;
          const b = borrowerById(loan.borrowerId);
          const hasPayments = loan.ledger.some(x=>x.type==="payment");
          const msg = hasPayments
            ? `Delete ${loan.loanId} (${b?b.name:"—"})? This loan has recorded payments — deleting it removes that history too. This can't be undone.`
            : `Delete ${loan.loanId} (${b?b.name:"—"})? This can't be undone.`;
          if(!window.confirm(msg)) return;
          loans = loans.filter(l=>l.loanId !== loan.loanId);
          toast(`${loan.loanId} deleted`);
          renderAll();
        });
      });
    }
    const archivedEl = document.getElementById("archived-loans-list");
    if(archivedEl){
      archivedEl.innerHTML = archivedLoans.length ? [...archivedLoans].sort((a,b)=>a.loanId.localeCompare(b.loanId)).map(loan=>{
        const b = borrowerById(loan.borrowerId);
        const st = computeLoanState(loan);
        const archivedTotalPaid = loan.ledger
          .filter(e=>e.type === "payment")
          .reduce((sum,e)=>sum + (Number(e.amount) || 0), 0);
        return `<div class="list-row">
          <div>
            <div class="row-title">${esc(loan.loanId)} · ${esc(b ? b.name : "—")}</div>
            <div class="row-sub">Disbursed ${fmtDate(loan.disbursedDate)} · ${peso(loan.principal)} · Completed ${loan.archivedAt ? fmtDate(loan.archivedAt) : ""}</div>
            <div class="row-sub">Paid in full · ${loan.ledger.filter(e=>e.type==="payment").length} payment record(s) · ${loan.ledger.filter(e=>e.type!=="payment").length} interest/adjustment record(s)</div>
          </div>
          <div style="display:flex; align-items:center; gap:6px;">
            <div style="text-align:right; margin-right:4px;"><div class="row-amount">${peso(archivedTotalPaid)}</div><span class="tag paid">Total paid</span></div>
            <button class="fire-btn" title="View borrower statement and complete loan records" data-archive-records="${esc(loan.borrowerId)}">📚</button>
            <button class="fire-btn" title="Restore to Active Loans" data-loan-restore="${esc(loan.loanId)}">↩️</button>
            <button class="fire-btn" title="Print loan agreement" data-loan-agreement="${esc(loan.loanId)}">📝</button>
          </div>
        </div>`;
      }).join("") : `<div class="empty-state">No completed loans yet.</div>`;
      archivedEl.querySelectorAll("[data-archive-records]").forEach(btn=>btn.addEventListener("click",()=>{
        const borrowerIndex = borrowers.findIndex(b=>b.id===btn.dataset.archiveRecords);
        if(borrowerIndex>=0) openBorrowerStatement(borrowerIndex);
      }));
      archivedEl.querySelectorAll("[data-loan-restore]").forEach(btn=>btn.addEventListener("click",()=>{
        const loan = loanById(btn.dataset.loanRestore);
        if(!loan) return;
        loan.archived = false;
        loan.archiveRestored = true;
        delete loan.archivedAt;
        toast(`${loan.loanId} restored to Active Loans`);
        renderAll();
      }));
      archivedEl.querySelectorAll("[data-loan-agreement]").forEach(btn=>btn.addEventListener("click",()=>printLoanAgreement(btn.dataset.loanAgreement)));
    }
    populateSelect("pay-loan", loans.filter(l=>!l.archived).map(l=>{
      const b = borrowerById(l.borrowerId);
      return {value:l.loanId, label:`${esc(l.loanId)} — ${esc(b?b.name:"—")} (${peso(computeLoanState(l).balance)} due)`};
    }), "Select a loan");
    updatePayInstallments();
    updatePayPreview();
  }

  function updatePayInstallments(){
    const select = document.getElementById("pay-installment");
    if(!select) return;
    const loan = loanById(document.getElementById("pay-loan").value);
    const current = select.value;
    if(!loan || loan.type !== "flat"){
      select.innerHTML = '<option value="">Automatic by payment date</option>';
      return;
    }
    const dates = flatInstallmentDates(loan);
    const state = computeLoanState(loan);
    const paidByDate = {};
    loan.ledger.filter(e=>e.type === "payment").forEach(e=>{
      if(e.installmentDate) paidByDate[e.installmentDate] = (paidByDate[e.installmentDate] || 0) + e.amount;
      else {
        const idx = dates.findIndex(d=>e.date <= d);
        if(idx >= 0) paidByDate[dates[idx]] = (paidByDate[dates[idx]] || 0) + e.amount;
      }
    });
    const totalPer = (loan.principal + loan.principal * (loan.rate/100) * flatInterestMonths(loan.term, loan.cycleDays, loan.excludeWeekends)) / Math.max(1, dates.length);
    select.innerHTML = '<option value="">Automatic by payment date</option>' + dates.map((d,i)=>{
      const remaining = Math.max(0, totalPer - (paidByDate[d] || 0));
      return `<option value="${d}">Installment ${i+1} — ${fmtDate(d)} — ${peso(remaining)} remaining</option>`;
    }).join("");
    if(current && dates.includes(current)) select.value = current;
  }

  function printLoanAgreement(loanId){
    const loan = loanById(loanId);
    if(!loan) return;
    const borrower = borrowerById(loan.borrowerId) || {};
    const maturity = loan.type === "flat" ? flatInstallmentDates(loan).slice(-1)[0] : null;
    const interest = loan.type === "flat" ? loan.principal * (loan.rate/100) * flatInterestMonths(loan.term, loan.cycleDays, loan.excludeWeekends) : null;
    const totalDue = loan.type === "flat" ? loan.principal + interest : null;
    const escHtml = v => esc(String(v == null ? "" : v));
    const doc = `<!doctype html><html><head><meta charset="utf-8"><title>Loan Agreement ${escHtml(loan.loanId)}</title><style>body{font:14px Arial,sans-serif;color:#222;max-width:800px;margin:35px auto;line-height:1.55}h1{text-align:center;font-size:22px}h2{font-size:16px;margin-top:24px}table{width:100%;border-collapse:collapse}td{padding:8px;border-bottom:1px solid #ddd}td:first-child{font-weight:bold;width:38%}.sign{display:flex;gap:50px;margin-top:70px}.sign div{flex:1;border-top:1px solid #333;padding-top:8px;text-align:center}.muted{color:#555;font-size:12px}@media print{button{display:none}body{margin:15mm}}</style></head><body><h1>LOAN AGREEMENT</h1><p>This Loan Agreement is made on __________________ between the following parties:</p><p><b>LENDER:</b> TD Microfinance Business, represented by ______________________________</p><p><b>BORROWER:</b> ${escHtml(borrower.name || "________________")}, of ${escHtml(borrower.address || "________________")}, mobile ${escHtml(borrower.phone || "________________")}.</p><h2>1. Loan Details</h2><table><tr><td>Loan reference</td><td>${escHtml(loan.loanId)}</td></tr><tr><td>Purpose</td><td>${escHtml(loan.purpose || "General purpose")}</td></tr><tr><td>Principal</td><td>${peso(loan.principal)}</td></tr><tr><td>Interest terms</td><td>${loan.type === "flat" ? `Fixed flat interest at ${loan.rate}% per month, calculated on original principal for the full agreed term.` : `${escHtml(typeLabel(loan.type))} loan at ${loan.rate}% per ${loan.cycleDays}-day cycle.`}</td></tr><tr><td>Agreed term</td><td>${loan.term ? `${loan.term} days` : "Open-ended"}</td></tr><tr><td>Disbursement date</td><td>${fmtDate(loan.disbursedDate)}</td></tr><tr><td>Final due date</td><td>${maturity ? fmtDate(maturity) : "Not fixed"}</td></tr>${totalDue !== null ? `<tr><td>Fixed total interest</td><td>${peso(interest)}</td></tr><tr><td><b>Total amount due</b></td><td><b>${peso(totalDue)}</b></td></tr>` : ""}</table><h2>2. Payment Terms</h2><p>For this fixed-term flat-rate loan, the borrower may make payments at any time and in any amount. Each payment will be credited to the outstanding amount due. The agreed flat interest remains fixed for the full term and is not recalculated because of partial or early payments. The entire outstanding balance must be paid on or before the final due date shown above.</p><p>Payments will be recorded by the lender, and the borrower may request a receipt or account statement. Any unpaid balance after the final due date remains payable, subject to applicable law and the terms legally agreed by the parties.</p><h2>3. Agreement</h2><p>Both parties confirm that they have read and understood the loan amount, interest, payment terms, and maturity date stated in this agreement, and agree to these terms voluntarily.</p><div class="sign"><div>Lender signature<br><br>Name: __________________</div><div>Borrower signature<br><br>Name: ${escHtml(borrower.name || "________________")}</div></div><div class="sign"><div>Witness signature<br><br>Name: __________________</div><div>Date signed<br><br>__________________</div></div><p class="muted">Template for review. Have this agreement checked for compliance with applicable Philippine laws before official use.</p><button onclick="window.print()">Print agreement</button></body></html>`;
    const win = window.open("", "_blank");
    if(!win){ toast("Please allow pop-ups to print the loan agreement"); return; }
    win.document.open(); win.document.write(doc); win.document.close();
  }

  /* ======================================================
     Render: Payments
  ====================================================== */
  function renderPayments(){
    const rows = [];
    loans.forEach(loan=>{
      const b = borrowerById(loan.borrowerId);
      loan.ledger.forEach((e,idx)=>{
        if(e.type!=="payment") return;
        rows.push({date:e.date, loanId:loan.loanId, borrower: b?b.name:"—", amount:e.amount, note:e.note, installmentDate:e.installmentDate, ledgerIndex:idx, archived:!!loan.archived});
      });
    });
    rows.sort((a,b)=>b.date.localeCompare(a.date));
    const el = document.getElementById("payments-list");
    el.innerHTML = rows.length ? rows.map(r=>`
      <div class="list-row">
        <div>
          <div class="row-title">${esc(r.borrower)}</div>
          <div class="row-sub">${esc(r.loanId)} · ${fmtDate(r.date)}${r.installmentDate ? " · Applied to installment due "+fmtDate(r.installmentDate) : ""}${r.note ? " · "+esc(r.note) : ""}</div>
        </div>
        <div style="display:flex; align-items:center; gap:6px;">
          <div class="row-amount">${peso(r.amount)}</div>
          ${r.archived ? '<span class="tag paid">Archived · read only</span>' : `<button class="fire-btn" title="Edit payment" data-pay-edit="${esc(r.loanId)}|${r.ledgerIndex}">✏️</button><button class="fire-btn" title="Delete payment" data-pay-delete="${esc(r.loanId)}|${r.ledgerIndex}">🗑️</button>`}
        </div>
      </div>`).join("") : `<div class="empty-note">No payments recorded yet.</div>`;

    el.querySelectorAll("[data-pay-edit]").forEach(btn=>{
      btn.addEventListener("click", ()=>{
        const [loanId, idx] = btn.dataset.payEdit.split("|");
        openEditPayment(loanId, parseInt(idx,10));
      });
    });
    el.querySelectorAll("[data-pay-delete]").forEach(btn=>{
      btn.addEventListener("click", ()=>{
        const [loanId, idx] = btn.dataset.payDelete.split("|");
        const loan = loanById(loanId);
        if(!loan || loan.archived){ toast("Archived loan records are read-only. Restore the loan before editing its payment history."); return; }
        const entry = loan.ledger[parseInt(idx,10)];
        if(!entry) return;
        if(!window.confirm(`Delete this payment of ${peso(entry.amount)} on ${fmtDate(entry.date)}?`)) return;
        loan.ledger.splice(parseInt(idx,10),1);
        toast("Payment deleted");
        renderAll();
      });
    });
  }

  let editingPayment = null; // {loanId, index}
  function openEditPayment(loanId, index){
    const loan = loanById(loanId);
    if(!loan || loan.archived){ toast("Archived loan records are read-only. Restore the loan before editing its payment history."); return; }
    const entry = loan.ledger[index];
    if(!entry) return;
    editingPayment = {loanId, index};
    document.getElementById("ep-amount").value = entry.amount;
    document.getElementById("ep-date").value = entry.date;
    document.getElementById("ep-note").value = entry.note || "";
    document.getElementById("ep-loan-label").textContent = `${loan.loanId} — ${(borrowerById(loan.borrowerId)||{}).name || "—"}`;
    document.getElementById("edit-payment-backdrop").classList.add("show");
  }

  function updatePayPreview(){
    const loanSel = document.getElementById("pay-loan");
    const preview = document.getElementById("pay-preview");
    const loan = loanById(loanSel.value);
    if(!loan){ preview.textContent = ""; return; }
    const st = computeLoanState(loan);
    const cycleText = st.totalCycles ? `cycle ${st.cyclesElapsed} of ${st.totalCycles}` : `cycle ${st.cyclesElapsed} (ongoing)`;
    preview.textContent = `Current balance: ${peso(st.balance)} · ${typeLabel(loan.type)} loan · ${cycleText}`;
  }

  /* ======================================================
     Cash flow event source and period views
  ====================================================== */
  function getCashflowEvents(){
    const events = [];
    business.capitalLog.forEach(c=>events.push({date:c.date, type:"Capital", detail:c.note||"Capital injection", amount:c.amount}));
    business.withdrawalLog.forEach(w=>events.push({date:w.date, type:"Withdrawal", detail:w.note||"Withdrawal", amount:-w.amount}));
    loans.forEach(loan=>{
      const b = borrowerById(loan.borrowerId);
      events.push({date:loan.disbursedDate, type:"Disbursement", detail:`${esc(loan.loanId)} — ${esc(b?b.name:"—")}`, amount:-loan.principal});
      loan.ledger.filter(e=>e.type==="payment").forEach(p=>{
        events.push({date:p.date, type:"Collection", detail:`${esc(loan.loanId)} — ${esc(b?b.name:"—")}`, amount:p.amount});
      });
    });
    return events.filter(e=>validDate(e.date)).sort((a,b)=>a.date.localeCompare(b.date));
  }

  function renderCashflow(){
    const allEvents = getCashflowEvents();
    const period = document.getElementById("cashflow-period");
    const value = document.getElementById("cashflow-period-value");
    const mode = period ? period.value : "all";
    const periods = [...new Set(allEvents.map(e=>mode==="month" ? e.date.slice(0,7) : e.date.slice(0,4)))].sort().reverse();
    if(value){
      const previous = value.value;
      value.innerHTML = `<option value="all">All ${mode==="month"?"months":"years"}</option>` + periods.map(x=>`<option value="${x}">${mode==="month"?fmtMonthLabel(x):x}</option>`).join("");
      value.value = periods.includes(previous) ? previous : "all";
      value.disabled = mode==="all" || !periods.length;
    }
    // Running cash is scoped to the selected year's record book; every year opens at zero.
    let running = 0;
    const allWithRunning = allEvents.map(e=>{ running += e.amount; return {...e, running}; });
    let withRunning = allWithRunning;
    if(mode!=="all" && value && value.value!=="all") withRunning = withRunning.filter(e=>e.date.startsWith(value.value));
    withRunning = [...withRunning].reverse();
    const body = document.getElementById("cashflow-body");
    body.innerHTML = withRunning.length ? withRunning.map(e=>`
      <tr>
        <td>${fmtDate(e.date)}</td><td>${esc(e.type)}</td><td>${esc(e.detail)}</td>
        <td style="color:${e.amount<0?'var(--pink-ink)':'var(--green-ink)'}; font-weight:700;">${e.amount<0?"-":"+"}${pesoWhole(Math.abs(e.amount))}</td>
        <td>${pesoWhole(e.running)}</td>
      </tr>`).join("") : `<tr><td colspan="5" style="text-align:center; color:var(--ink-soft); padding:20px;">No activity for this period</td></tr>`;
  }

  function fmtMonthLabel(ym){
    const [y,m] = ym.split("-").map(Number);
    return new Date(y,m-1,1).toLocaleDateString(undefined,{month:"long",year:"numeric"});
  }

  function renderYearlyRecords(){
    const years = new Set();
    getCashflowEvents().forEach(e=>years.add(e.date.slice(0,4)));
    loans.forEach(l=>{ if(validDate(l.disbursedDate)) years.add(l.disbursedDate.slice(0,4)); });
    const rows = [...years].sort().reverse().map(year=>{
      const events = getCashflowEvents().filter(e=>e.date.startsWith(year));
      const sumType = type => events.filter(e=>e.type===type).reduce((sum,e)=>sum+Math.abs(e.amount),0);
      const yearLoans = loans.filter(l=>l.disbursedDate && l.disbursedDate.startsWith(year));
      const capital = sumType("Capital"), lent = sumType("Disbursement"), collections = sumType("Collection"), withdrawals = sumType("Withdrawal");
      const net = events.reduce((sum,e)=>sum+e.amount,0);
      return `<tr><td><strong>${year}</strong></td><td>${yearLoans.length}</td><td>${pesoWhole(capital)}</td><td>${pesoWhole(lent)}</td><td>${pesoWhole(collections)}</td><td>${pesoWhole(withdrawals)}</td><td style="font-weight:700;color:${net<0?'var(--pink-ink)':'var(--green-ink)'}">${pesoWhole(net)}</td></tr>`;
    });
    document.getElementById("yearly-records-body").innerHTML = rows.length ? rows.join("") : `<tr><td colspan="7" style="text-align:center;color:var(--ink-soft);padding:20px;">No yearly records yet</td></tr>`;
  }

  /* ======================================================
     Render: Summary
  ====================================================== */
  function renderSummary(){
    const byType = {flat:{count:0, principal:0, outstanding:0}, diminishing:{count:0, principal:0, outstanding:0}, flexible:{count:0, principal:0, outstanding:0}};
    loans.forEach(loan=>{
      const st = computeLoanState(loan);
      byType[loan.type].count++;
      byType[loan.type].principal += loan.principal;
      byType[loan.type].outstanding += st.balance;
    });
    const typesBody = document.getElementById("summary-types");
    typesBody.innerHTML = Object.keys(byType).map(t=>`
      <tr>
        <td><span class="tag ${esc(t)}">${typeLabel(t)}</span></td>
        <td>${byType[t].count}</td>
        <td>${pesoWhole(byType[t].principal)}</td>
        <td>${pesoWhole(byType[t].outstanding)}</td>
      </tr>`).join("");

    const borrowerRows = borrowers.map(b=>{
      const bLoans = loans.filter(l=>l.borrowerId===b.id);
      const states = bLoans.map(l=>computeLoanState(l));
      const outstanding = states.reduce((s,st)=>s+st.balance,0);
      const worst = states.some(st=>st.status==="overdue") ? "overdue" : states.some(st=>st.status==="due") ? "due" : states.length ? "on-track" : "pending";
      return {name:b.name, count:bLoans.length, outstanding, worst};
    }).filter(r=>r.count>0).sort((a,b)=>b.outstanding-a.outstanding);
    const borrowersBody = document.getElementById("summary-borrowers");
    borrowersBody.innerHTML = borrowerRows.length ? borrowerRows.map(r=>`
      <tr>
        <td>${esc(r.name)}</td>
        <td>${r.count}</td>
        <td>${pesoWhole(r.outstanding)}</td>
        <td><span class="tag ${esc(r.worst)}">${r.worst==="overdue"?"Overdue":r.worst==="due"?"Due soon":"On track"}</span></td>
      </tr>`).join("") : `<tr><td colspan="4" style="text-align:center; color:var(--ink-soft); padding:20px;">No loans yet</td></tr>`;
  }

  /* ======================================================
     Completed loan archive
  ====================================================== */
  function syncLoanArchive(){
    // A fully settled loan is moved out of Active Loans without deleting any data.
    // If a payment edit/backtrack reopens a balance, it returns to Active Loans.
    loans.forEach(loan=>{
      const st = computeLoanState(loan);
      if(st.balance <= 0.5 && !loan.archived && !loan.archiveRestored){
        loan.archived = true;
        loan.archivedAt = todayISO();
      } else if(st.balance > 0.5 && loan.archived){
        loan.archived = false;
        loan.archiveRestored = false;
        delete loan.archivedAt;
      }
    });
  }

  /* ======================================================
     Render orchestrator
  ====================================================== */
  function renderAll(){
    syncLoanArchive();
    renderDashboard();
    renderBorrowers();
    renderLoans();
    renderPayments();
    renderCashflow();
    renderYearlyRecords();
    renderSummary();
    applyAllSearches();
    saveData();
  }

  /* ======================================================
     Borrower add / edit / delete / statement
  ====================================================== */
  let editingBorrowerIndex = -1;
  function openBorrowerForm(index){
    editingBorrowerIndex = index;
    const isEdit = index > -1;
    document.getElementById("nb-modal-title").textContent = isEdit ? "Edit borrower" : "Add borrower";
    document.getElementById("nb-modal-sub").textContent = isEdit ? "Update this member's profile details." : "Create a new member account.";
    document.getElementById("add-borrower-save").textContent = isEdit ? "Save changes" : "Save borrower";
    const b = isEdit ? borrowers[index] : null;
    document.getElementById("nb-name").value = b ? b.name : "";
    document.getElementById("nb-phone").value = b ? b.phone : "";
    document.getElementById("nb-address").value = b ? b.address : "";
    document.getElementById("nb-branch").value = b ? b.branch : "Misamis Oriental — Main";
    document.getElementById("add-borrower-backdrop").classList.add("show");
  }
  document.getElementById("btn-add-borrower").addEventListener("click", ()=>openBorrowerForm(-1));
  document.getElementById("add-borrower-cancel").addEventListener("click", ()=>{
    document.getElementById("add-borrower-backdrop").classList.remove("show");
  });
  document.getElementById("add-borrower-save").addEventListener("click", ()=>{
    const name = document.getElementById("nb-name").value.trim();
    const phone = document.getElementById("nb-phone").value.trim();
    const address = document.getElementById("nb-address").value.trim();
    const branch = document.getElementById("nb-branch").value;
    if(!name){ toast("Enter the borrower's full name"); return; }
    if(!phone){ toast("Add a contact number"); return; }

    if(editingBorrowerIndex > -1){
      const b = borrowers[editingBorrowerIndex];
      b.name = name; b.phone = phone; b.address = address || "—"; b.branch = branch;
      toast(`${name}'s profile updated`);
    } else {
      borrowerSeq += 1;
      borrowers.unshift({id:`TD-${borrowerSeq}`, name, phone, address: address || "—", branch, since:new Date().toLocaleDateString("en-US",{month:"short", year:"numeric"})});
      toast(`Borrower added — TD-${borrowerSeq}`);
    }
    document.getElementById("add-borrower-backdrop").classList.remove("show");
    document.getElementById("nb-name").value = "";
    document.getElementById("nb-phone").value = "";
    document.getElementById("nb-address").value = "";
    document.getElementById("nb-branch").value = "Misamis Oriental — Main";
    renderAll();
  });

  let currentStatementIndex = -1;

  function buildLoanBlockHTML(loan, borrower){
    const st = computeLoanState(loan);
    const payRows = [];
    loan.ledger.forEach((e, idx)=>{
      if(e.type !== "payment") return;
      const impact = computePaymentImpact(loan, idx);
      payRows.push({date:e.date, amount:e.amount, interest:impact.interestApplied, capital:impact.capitalApplied, balanceAfter:impact.balanceAfter});
    });
    payRows.sort((a,b)=>b.date.localeCompare(a.date));

    const paymentsHTML = payRows.length ? payRows.map(p=>`
      <tr>
        <td>${fmtDate(p.date)}</td>
        <td>${pesoWhole(p.amount)}</td>
        <td>${pesoWhole(p.interest)}</td>
        <td>${p.capital>0.5 ? pesoWhole(p.capital) : "—"}</td>
        <td>${pesoWhole(p.balanceAfter)}</td>
      </tr>`).join("") : `<tr><td colspan="5" style="text-align:center; color:var(--ink-soft); padding:14px;">No payments on record</td></tr>`;

    return `
    <div class="stmt-loan-block" data-loan-id="${esc(loan.loanId)}">
      <div class="stmt-loan-title">
        <h4>Loan ${esc(loan.loanId)} — ${typeLabel(loan.type)}</h4>
        <button class="btn btn-ghost btn-sm no-print" data-print-loan="${esc(loan.loanId)}">🖨 Print this loan only</button>
      </div>
      <div class="statement-section">
        <div class="statement-row"><span>Disburse date</span><strong>${fmtDate(loan.disbursedDate)}</strong></div>
        <div class="statement-row"><span>Principal</span><strong>${pesoWhole(loan.principal)}</strong></div>
        <div class="statement-row"><span>Rate</span><strong>${loan.rate}%/cycle</strong></div>
        <div class="statement-row"><span>Interest collected</span><strong>${pesoWhole(st.interestPaid)}</strong></div>
        <div class="statement-row"><span>Capital collected</span><strong>${pesoWhole(st.principalPaid)}</strong></div>
        <div class="statement-row"><span>Outstanding balance</span><strong>${pesoWhole(st.balance)}</strong></div>
        <div class="statement-row"><span>Status</span><strong>${statusLabel(st)}</strong></div>
      </div>
      <h4 style="font-size:11.5px; text-transform:uppercase; letter-spacing:0.04em; color:var(--ink-soft); font-weight:700; margin:0 0 8px 0;">Payments</h4>
      <table class="mini-table" style="margin-bottom:10px;">
        <thead><tr><th>Date</th><th>Amount</th><th>Interest</th><th>Capital</th><th>Balance after</th></tr></thead>
        <tbody>${paymentsHTML}</tbody>
      </table>
      <div class="statement-sign">
        <div>Borrower signature</div>
        <div>Loan officer signature</div>
      </div>
    </div>`;
  }

  function openBorrowerStatement(index){
    currentStatementIndex = index;
    const b = borrowers[index];
    const bLoans = loans.filter(l=>l.borrowerId===b.id);

    const headerHTML = `
      <div class="statement-head">
        <div>
          <div class="statement-brand">TD Microfinance Business</div>
          <div class="statement-branch">${esc(b.branch)}</div>
        </div>
        <div class="statement-date">Statement date<br>${fmtDate(todayISO())}</div>
      </div>
      <div class="statement-section">
        <div class="statement-row"><span>Borrower</span><strong>${esc(b.name)}</strong></div>
        <div class="statement-row"><span>Member ID</span><strong>${esc(b.id)}</strong></div>
        <div class="statement-row"><span>Contact number</span><strong>${esc(b.phone)}</strong></div>
        <div class="statement-row"><span>Address</span><strong>${esc(b.address)}</strong></div>
      </div>`;

    const totalLoansAmount = bLoans.reduce((sum, loan)=>sum + (Number(loan.principal)||0), 0);
    const totalInterestPaid = bLoans.reduce((sum, loan)=>sum + (computeLoanState(loan).interestPaid||0), 0);
    const totalAmountPaid = bLoans.reduce((sum, loan)=>sum + (computeLoanState(loan).totalPaid||0), 0);
    const outstandingBalance = bLoans.reduce((sum, loan)=>sum + Math.max(0, computeLoanState(loan).balance||0), 0);
    const summaryHTML = `
      <div class="statement-section borrower-total-summary" style="margin-top:14px;">
        <div class="statement-row"><span>Total loans</span><strong>${pesoWhole(totalLoansAmount)}</strong></div>
        <div class="statement-row"><span>Total interest paid</span><strong>${pesoWhole(totalInterestPaid)}</strong></div>
        <div class="statement-row"><span>Total amount paid</span><strong>${pesoWhole(totalAmountPaid)}</strong></div>
        <div class="statement-row"><span>Outstanding balance</span><strong>${pesoWhole(outstandingBalance)}</strong></div>
        <button type="button" class="btn btn-secondary btn-block no-print" id="borrower-open-audit" style="margin-top:12px;">View all audit records</button>
      </div>`;
    const blocksHTML = bLoans.length
      ? bLoans.map(l=>buildLoanBlockHTML(l, b)).join("")
      : `<div class="empty-state">No loans on record for this borrower yet.</div>`;

    document.getElementById("stmt-loan-blocks").innerHTML = headerHTML + summaryHTML + blocksHTML;
    document.getElementById("borrower-open-audit")?.addEventListener("click", openBorrowerAudit);

    document.querySelectorAll("[data-print-loan]").forEach(btn=>{
      btn.addEventListener("click", ()=>printSingleLoan(btn.dataset.printLoan));
    });

    document.getElementById("borrower-stmt-backdrop").classList.add("show");
  }

  function openBorrowerAudit(){
    const b = borrowers[currentStatementIndex];
    if(!b) return;
    const bLoans = loans.filter(l=>l.borrowerId===b.id);
    const entries = [];
    bLoans.forEach(loan=>{
      entries.push({date:loan.disbursedDate, loanId:loan.loanId, entry:"Disbursement", amount:Number(loan.principal)||0, interest:0, capital:0, note:"Loan released"});
      (loan.ledger||[]).forEach((entry,idx)=>{
        if(entry.type==="payment"){
          const impact=computePaymentImpact(loan,idx);
          entries.push({date:entry.date,loanId:loan.loanId,entry:"Payment",amount:Number(entry.amount)||0,interest:impact.interestApplied||0,capital:impact.capitalApplied||0,note:entry.note||""});
        } else if(entry.type==="adjustment"){
          entries.push({date:entry.date,loanId:loan.loanId,entry:"Adjustment",amount:Number(entry.amount)||0,interest:0,capital:0,note:entry.note||"Balance adjustment"});
        }
      });
    });
    entries.sort((a,b)=>a.date.localeCompare(b.date)||a.loanId.localeCompare(b.loanId));
    document.getElementById("borrower-audit-content").innerHTML = `
      <h3>All audit records – ${esc(b.name)}</h3>
      <p class="muted">Complete chronological history across all loans for this borrower.</p>
      <div style="overflow-x:auto;">
        <table class="mini-table">
          <thead><tr><th>Date</th><th>Loan ID</th><th>Entry</th><th>Amount</th><th>Interest</th><th>Capital</th><th>Note</th></tr></thead>
          <tbody>${entries.map(e=>`<tr><td>${fmtDate(e.date)}</td><td>${esc(e.loanId)}</td><td>${esc(e.entry)}</td><td>${pesoWhole(e.amount)}</td><td>${pesoWhole(e.interest)}</td><td>${pesoWhole(e.capital)}</td><td>${esc(e.note)}</td></tr>`).join("")}</tbody>
        </table>
      </div>`;
    document.getElementById("borrower-audit-backdrop").classList.add("show");
  }
  document.getElementById("borrower-audit-close").addEventListener("click",()=>{
    document.getElementById("borrower-audit-backdrop").classList.remove("show");
  });

  function printSingleLoan(loanId){
    document.body.classList.add("print-single-loan");
    document.querySelectorAll(".stmt-loan-block").forEach(block=>{
      block.classList.toggle("print-target", block.dataset.loanId === loanId);
    });
    window.print();
  }
  window.addEventListener("afterprint", ()=>{
    document.body.classList.remove("print-single-loan");
    document.querySelectorAll(".stmt-loan-block").forEach(b=>b.classList.remove("print-target"));
  });

  document.getElementById("borrower-stmt-close").addEventListener("click", ()=>{
    document.getElementById("borrower-stmt-backdrop").classList.remove("show");
  });
  document.getElementById("borrower-stmt-print").addEventListener("click", ()=>{
    document.body.classList.remove("print-single-loan");
    document.querySelectorAll(".stmt-loan-block").forEach(b=>b.classList.remove("print-target"));
    window.print();
  });
  document.getElementById("borrower-stmt-edit").addEventListener("click", ()=>{
    const index = currentStatementIndex;
    document.getElementById("borrower-stmt-backdrop").classList.remove("show");
    openBorrowerForm(index);
  });
  document.getElementById("borrower-stmt-delete").addEventListener("click", ()=>{
    const b = borrowers[currentStatementIndex];
    if(!b) return;
    const hasLoans = loans.some(l=>l.borrowerId===b.id);
    if(hasLoans){ toast("Can't delete — this borrower has loan records. Remove their loans first."); return; }
    const confirmed = window.confirm(`Delete ${b.name}'s account (${b.id})? This cannot be undone.`);
    if(!confirmed) return;
    borrowers.splice(currentStatementIndex,1);
    document.getElementById("borrower-stmt-backdrop").classList.remove("show");
    toast(`${b.name}'s account was deleted`);
    renderAll();
  });

  /* ======================================================
     Loans: add + type pill helper
  ====================================================== */
  function wireTypePills(containerId, onSelect){
    const group = document.getElementById(containerId);
    group.querySelectorAll(".radio-pill").forEach(p=>{
      p.addEventListener("click", ()=>{
        group.querySelectorAll(".radio-pill").forEach(x=>x.classList.remove("active"));
        p.classList.add("active");
        onSelect(p.dataset.val);
      });
    });
  }
  let nlType = "flat";
  function updateNlTermVisibility(type){
    const isOpenEnded = type !== "flat";
    document.getElementById("nl-term-wrap").style.display = isOpenEnded ? "none" : "block";
    document.getElementById("nl-term-note").style.display = isOpenEnded ? "block" : "none";
    document.getElementById("nl-term-row").classList.toggle("single-col", isOpenEnded);
    const flatHint = document.getElementById("nl-flat-collection-hint");
    if(flatHint) flatHint.style.display = isOpenEnded ? "none" : "block";
    if(isOpenEnded) document.getElementById("nl-term").value = "";
  }
  wireTypePills("nl-type", v=>{
    nlType=v;
    document.getElementById("nl-type-hint").textContent = typeHint(v);
    updateNlTermVisibility(v);
  });
  document.getElementById("nl-type-hint").textContent = typeHint(nlType);

  document.getElementById("btn-add-loan").addEventListener("click", ()=>openLoanForm(null));
  document.getElementById("loans-sort")?.addEventListener("change", renderLoans);
  document.getElementById("add-loan-cancel").addEventListener("click", ()=>{
    document.getElementById("add-loan-backdrop").classList.remove("show");
  });

  function updateSkipVisibility(prefix){
    const isDaily = parseInt(document.getElementById(prefix+"-cycle").value,10) === 1;
    document.getElementById(prefix+"-skip-wrap").style.display = isDaily ? "block" : "none";
    if(!isDaily) document.getElementById(prefix+"-skip-weekends").checked = false;
  }
  function syncFlexibleFrequencyOptions(){
    const nlOption = document.querySelector('#nl-cycle option[value="0"]');
    const ccOption = document.querySelector('#cc-cycle option[value="0"]');
    if(nlOption) nlOption.disabled = nlType !== "flat";
    if(ccOption) ccOption.disabled = ccType !== "flat";
    if(nlOption && nlOption.disabled && document.getElementById("nl-cycle").value === "0") document.getElementById("nl-cycle").value = "30";
    if(ccOption && ccOption.disabled && document.getElementById("cc-cycle").value === "0") document.getElementById("cc-cycle").value = "30";
  }
  document.getElementById("nl-cycle").addEventListener("change", ()=>updateSkipVisibility("nl"));
  document.getElementById("cc-cycle").addEventListener("change", ()=>{ updateSkipVisibility("cc"); updateCalculator(); });
  document.getElementById("nl-type").addEventListener("click", ()=>syncFlexibleFrequencyOptions());
  document.getElementById("cc-type").addEventListener("click", ()=>{ syncFlexibleFrequencyOptions(); updateCalculator(); });

  let editingLoanId = null;
  function openLoanForm(loanId){
    editingLoanId = loanId;
    const isEdit = !!loanId;
    const loan = isEdit ? loanById(loanId) : null;
    document.getElementById("nl-modal-title").textContent = isEdit ? `Edit loan ${loan.loanId}` : "New loan";
    document.getElementById("nl-modal-desc").textContent = isEdit ? "Update the loan terms. Existing payments and adjustments stay on the ledger." : "Set up the loan terms. You can backtrack payments any time after.";
    document.getElementById("add-loan-save").textContent = isEdit ? "Save changes" : "Create loan";

    document.getElementById("nl-borrower").value = loan ? loan.borrowerId : "";
    document.getElementById("nl-purpose").value = loan ? loan.purpose : "";
    document.getElementById("nl-principal").value = loan ? loan.principal : "";
    document.getElementById("nl-rate").value = loan ? loan.rate : "";
    document.getElementById("nl-term").value = loan && loan.term ? loan.term : "";
    document.getElementById("nl-cycle").value = loan ? loan.cycleDays : "30";
    document.getElementById("nl-skip-weekends").checked = !!(loan && loan.excludeWeekends);
    updateSkipVisibility("nl");
    document.getElementById("nl-date").value = loan ? loan.disbursedDate : todayISO();

    const type = loan ? loan.type : "flat";
    document.querySelector(`#nl-type [data-val="${type}"]`).click();

    document.getElementById("add-loan-backdrop").classList.add("show");
  }

  document.getElementById("add-loan-save").addEventListener("click", ()=>{
    const borrowerId = document.getElementById("nl-borrower").value;
    const purpose = document.getElementById("nl-purpose").value.trim();
    const principal = parseFloat(document.getElementById("nl-principal").value);
    const rate = parseFloat(document.getElementById("nl-rate").value);
    const isOpenEnded = nlType !== "flat";
    const term = isOpenEnded ? null : parseInt(document.getElementById("nl-term").value,10);
    const cycleDays = parseInt(document.getElementById("nl-cycle").value,10);
    const excludeWeekends = cycleDays === 1 && (nlType === "flat" || document.getElementById("nl-skip-weekends").checked);
    const disbursedDate = document.getElementById("nl-date").value || todayISO();

    if(!borrowerId){ toast("Select a borrower"); return; }
    if(!principal || principal < 500){ toast("Enter a principal of at least ₱500"); return; }
    if(!rate || rate <= 0){ toast("Enter an interest rate"); return; }
    if(!isOpenEnded && (!term || term <= 0)){ toast("Enter a loan term"); return; }
    if(cycleDays < 0 || !Number.isFinite(cycleDays) || (cycleDays === 0 && nlType !== "flat")){ toast("Flexible collection is available for flat-rate loans only"); return; }
    if(!/^\d{4}-\d{2}-\d{2}$/.test(disbursedDate) || Number.isNaN(new Date(disbursedDate+"T00:00:00").getTime())){ toast("Enter a valid disbursement date"); return; }

    const ag = aggregate();

    if(editingLoanId){
      const loan = loanById(editingLoanId);
      const increase = principal - loan.principal;
      if(increase > 0.5 && increase > ag.cashAvailable){
        toast(`Not enough cash available to raise this loan by ${peso(increase)} — only ${peso(ag.cashAvailable)} on hand`);
        return;
      }
      loan.borrowerId = borrowerId;
      loan.purpose = purpose || "General purpose";
      loan.type = nlType;
      loan.principal = principal;
      loan.rate = rate;
      loan.term = term;
      loan.cycleDays = cycleDays;
      loan.excludeWeekends = excludeWeekends;
      loan.disbursedDate = disbursedDate;
      toast(`${loan.loanId} updated`);
    } else {
      if(principal > ag.cashAvailable){
        toast(`Not enough cash available — you have ${peso(ag.cashAvailable)} but this loan needs ${peso(principal)}`);
        return;
      }
      loanSeq += 1;
      const newId = `LN${String(loanSeq).padStart(3,"0")}`;
      loans.unshift({loanId:newId, borrowerId, purpose: purpose||"General purpose", type:nlType, principal, rate, term, cycleDays, excludeWeekends, disbursedDate, ledger:[]});
      toast(`Loan created — ${newId}`);
    }
    document.getElementById("add-loan-backdrop").classList.remove("show");
    renderAll();
  });

  /* ======================================================
     Backtrack modal
  ====================================================== */
  let backtrackLoanId = null;
  function openBacktrack(loanId){
    const targetLoan = loanById(loanId);
    if(!targetLoan) return;
    if(targetLoan.archived){ toast("Archived loan records are read-only. Restore the loan before making adjustments."); return; }
    backtrackLoanId = loanId;
    refreshBacktrack();
    document.getElementById("bt-pay-date").value = todayISO();
    document.getElementById("backtrack-backdrop").classList.add("show");
  }
  function refreshBacktrack(){
    const loan = loanById(backtrackLoanId);
    if(!loan) return;
    const b = borrowerById(loan.borrowerId);
    const st = computeLoanState(loan);
    document.getElementById("bt-loan-id").textContent = loan.loanId;
    document.getElementById("bt-loan-sub").textContent = `${b?b.name:"—"} · ${typeLabel(loan.type)} · ${peso(loan.principal)} principal at ${loan.rate}% per ${loan.cycleDays}-day cycle${loan.excludeWeekends ? " (weekdays only)" : ""}${loan.term ? ` · ${loan.term}-day term` : " · open-ended, no fixed term"}`;
    document.getElementById("bt-balance").textContent = peso(st.balance);
    document.getElementById("bt-interest-paid").textContent = peso(st.interestPaid);
    document.getElementById("bt-cycles").textContent = st.totalCycles ? `${st.cyclesElapsed} / ${st.totalCycles}` : `${st.cyclesElapsed} (ongoing)`;

    const isFlat = loan.type === "flat";

    // One unified record: real ledger entries (disbursement/payment/adjustment) plus a
    // computed "interest" line for any cycle that left something unpaid — so the whole
    // story lives in one place instead of a separate cycle-by-cycle breakdown.
    const realEntries = [{date:loan.disbursedDate, type:"disbursement", amount:loan.principal, note:"Loan disbursed"}, ...loan.ledger];

    const interestEntries = st.schedule.filter(s=>s.unpaid>0.5).map(s=>{
      let note, amount;
      if(isFlat){
        amount = s.totalDue;
        note = `${peso(s.totalDue)} due this cycle — ${peso(s.unpaid)} short`;
      } else if(loan.type === "flexible"){
        amount = s.interest;
        note = s.rolled > 0.5
          ? `Interest accrued — ${peso(s.rolled)} rolled into principal (compounds next cycle)`
          : `Interest accrued — ${peso(s.unpaid)} left unpaid`;
      } else { // diminishing
        amount = s.interest;
        note = `Interest accrued — ${peso(s.unpaid)} unpaid, carried as arrears (doesn't compound)`;
      }
      return {date:s.date, type:"interest", amount, note};
    });

    const entries = [...realEntries, ...interestEntries].sort((a,b)=>{
      const cmp = a.date.localeCompare(b.date);
      if(cmp !== 0) return cmp;
      // same date: disbursement first, then payments/adjustments, then the computed interest note
      const rank = {disbursement:0, payment:1, adjustment:1, interest:2};
      return (rank[a.type]??1) - (rank[b.type]??1);
    });

    // Outstanding balance after each row, settled to the end of that row's own cycle (or
    // today, whichever is earlier) — not the row's raw date. A payment dated a day or two
    // before its cycle's actual boundary would otherwise show a "balance after" that
    // hasn't caught up with that cycle's own interest yet, which is misleading and can
    // drift out of sync with the loan's real current balance shown elsewhere.
    const balanceCache = {};
    entries.forEach(e=>{
      if(e.type === "disbursement"){
        e.balanceAfter = loan.principal;
        return;
      }
      const cycleNum = cycleIndexForDate(loan, e.date);
      const cycleBoundary = addCycles(loan.disbursedDate, loan.cycleDays, cycleNum, loan.excludeWeekends);
      const settledAsOf = toISO(cycleBoundary) < todayISO() ? cycleBoundary : today();
      const key = toISO(settledAsOf);
      if(balanceCache[key] === undefined){
        balanceCache[key] = computeLoanState(loan, settledAsOf).balance;
      }
      e.balanceAfter = balanceCache[key];
    });

    const ledgerBody = document.getElementById("bt-ledger");
    ledgerBody.innerHTML = entries.map(e=>`
      <tr${e.type==="interest" ? ' style="color:var(--ink-soft);"' : ''}>
        <td>${fmtDate(e.date)}</td>
        <td style="text-transform:capitalize;">${esc(e.type)}</td>
        <td>${e.type==="disbursement" ? "" : (e.type==="adjustment" ? "→ " : "")}${peso(e.amount)}</td>
        <td>${peso(e.balanceAfter)}</td>
        <td>${esc(e.note||"")}</td>
      </tr>`).join("");

    // Automatically preview the next upcoming cycle — a forecast, not an actual event yet —
    // so there's a running sense of what's coming due and how much interest it will add.
    const upcomingBody = document.getElementById("bt-ledger-upcoming");
    let nextCycleNum = st.cyclesElapsed + 1;
    let nextDueDate = toISO(st.dueDate || addCycles(loan.disbursedDate, loan.cycleDays, nextCycleNum, loan.excludeWeekends));
    let flatRemainingForNext = null;
    // Flat-rate loans can have payments recorded early against a selected future installment.
    // Find the first installment that is not fully covered, regardless of today's date, so
    // the displayed next due date updates immediately after advance/partial payment records.
    if(isFlat && st.totalCycles){
      const dates = flatInstallmentDates(loan);
      const perCycleTotal = (loan.principal + loan.principal*(loan.rate/100)*flatInterestMonths(loan.term, loan.cycleDays, loan.excludeWeekends)) / st.totalCycles;
      let prevBoundary = toISO(addDays(loan.disbursedDate, -1));
      let found = false;
      for(let i=0;i<dates.length;i++){
        const dueDate = dates[i];
        const paid = loan.ledger.filter(e=>e.type === "payment" && (
          e.installmentDate ? e.installmentDate === dueDate : (e.date > prevBoundary && e.date <= dueDate)
        )).reduce((sum,e)=>sum+Number(e.amount||0),0);
        const remaining = Math.max(0, perCycleTotal-paid);
        if(remaining > 0.5){
          nextCycleNum = i+1;
          nextDueDate = dueDate;
          flatRemainingForNext = remaining;
          found = true;
          break;
        }
        prevBoundary = dueDate;
      }
      if(!found) nextCycleNum = dates.length+1;
    }
    const loanMatured = st.totalCycles && nextCycleNum > st.totalCycles;
    if(st.balance <= 0.5 || loanMatured){
      upcomingBody.innerHTML = "";
    } else {
      let projInterest, projTotal, projNote;
      if(isFlat){
        const perCyclePrincipal = loan.principal / st.totalCycles;
        const perCycleInterest = (loan.principal*(loan.rate/100)*flatInterestMonths(loan.term, loan.cycleDays, loan.excludeWeekends)) / st.totalCycles;
        projInterest = perCycleInterest;
        projTotal = flatRemainingForNext ?? (perCyclePrincipal + perCycleInterest);
        projNote = `Projected — ${peso(projTotal)} remaining for installment ${nextCycleNum}`;
      } else {
        const base = st.principalBase !== null ? st.principalBase : st.balance;
        projInterest = base * (loan.rate/100);
        projTotal = st.balance + projInterest;
        projNote = loan.type === "flexible"
          ? `Projected — if unpaid, ${peso(projInterest)} rolls in, bringing the balance to ${peso(projTotal)}`
          : `Projected — if unpaid, ${peso(projInterest)} carries as arrears, bringing the balance to ${peso(projTotal)}`;
      }
      upcomingBody.innerHTML = `
      <tr style="color:var(--ink-soft); border-top:2px dashed var(--line);">
        <td>${fmtDate(nextDueDate)}</td>
        <td style="text-transform:capitalize;">Upcoming</td>
        <td>${peso(projInterest)}</td>
        <td>${peso(projTotal)}</td>
        <td>${projNote}</td>
      </tr>`;
    }
    saveData();
  }
  document.getElementById("backtrack-close").addEventListener("click", ()=>{
    document.getElementById("backtrack-backdrop").classList.remove("show");
    renderAll();
  });
  document.getElementById("bt-add-payment").addEventListener("click", ()=>{
    const loan = loanById(backtrackLoanId);
    const date = document.getElementById("bt-pay-date").value || todayISO();
    const amount = parseFloat(document.getElementById("bt-pay-amount").value);
    if(isNaN(amount) || amount < 0){ toast("Enter an amount — use 0 if nothing was paid that cycle"); return; }
    const dup = loan.type === "flat" ? null : findDuplicateCyclePayment(loan, date, -1);
    if(dup){ toast(`This due cycle already has a payment logged (${fmtDate(dup.date)}) — edit that entry instead`); return; }
    loan.archiveRestored = false;
    loan.ledger.push({date, type:"payment", amount, note: amount === 0 ? "No payment received — unpaid interest rolls in as usual" : "Backtracked payment"});
    document.getElementById("bt-pay-amount").value = "";
    refreshBacktrack();
    toast(amount === 0 ? "Logged as unpaid — interest rolls into the balance" : "Payment added to ledger");
  });

  /* ======================================================
     Payments page
  ====================================================== */
  document.getElementById("pay-loan").addEventListener("change", ()=>{ updatePayInstallments(); updatePayPreview(); });
  document.getElementById("pay-date").value = todayISO();
  document.getElementById("btn-record-payment").addEventListener("click", ()=>{
    const loanId = document.getElementById("pay-loan").value;
    const amount = parseFloat(document.getElementById("pay-amount").value);
    const date = document.getElementById("pay-date").value || todayISO();
    const note = document.getElementById("pay-note").value.trim();
    if(!loanId){ toast("Select a loan"); return; }
    if(isNaN(amount) || !Number.isFinite(amount) || amount < 0){ toast("Enter an amount — use 0 if nothing was paid"); return; }
    if(!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(new Date(date+"T00:00:00").getTime())){ toast("Enter a valid payment date"); return; }
    const loan = loanById(loanId);
    if(!loan){ toast("Selected loan was not found"); return; }
    const installmentDate = document.getElementById("pay-installment").value || "";
    if(installmentDate && loan.type !== "flat"){ toast("Specific installment selection is available for flat-rate loans"); return; }
    if(installmentDate && !flatInstallmentDates(loan).includes(installmentDate)){ toast("Choose a valid installment date"); return; }
    const dup = loan.type === "flat" ? null : findDuplicateCyclePayment(loan, date, -1);
    if(dup){ toast(`This due cycle already has a payment logged (${fmtDate(dup.date)}) — edit that entry instead`); return; }
    loan.archiveRestored = false;
    loan.ledger.push({date, type:"payment", amount, note: note || (amount === 0 ? "No payment received" : ""), ...(installmentDate ? {installmentDate} : {})});
    // Clear the entire payment-entry form after a successful record. Saved ledger data remains intact.
    document.getElementById("pay-loan").value = "";
    document.getElementById("pay-amount").value = "";
    document.getElementById("pay-date").value = todayISO();
    document.getElementById("pay-note").value = "";
    document.getElementById("pay-installment").value = "";
    updatePayInstallments();
    updatePayPreview();
    toast(amount === 0 ? "Logged as unpaid for this cycle" : (installmentDate ? `Payment recorded for installment due ${fmtDate(installmentDate)}` : "Payment recorded"));
    renderAll();
  });

  document.getElementById("edit-payment-cancel").addEventListener("click", ()=>{
    document.getElementById("edit-payment-backdrop").classList.remove("show");
  });
  document.getElementById("edit-payment-save").addEventListener("click", ()=>{
    if(!editingPayment) return;
    const loan = loanById(editingPayment.loanId);
    if(!loan) return;
    if(loan.archived){ toast("Archived loan records are read-only. Restore the loan before editing."); return; }
    const entry = loan.ledger[editingPayment.index];
    if(!entry) return;
    const amount = parseFloat(document.getElementById("ep-amount").value);
    const date = document.getElementById("ep-date").value || todayISO();
    const note = document.getElementById("ep-note").value.trim();
    if(isNaN(amount) || !Number.isFinite(amount) || amount < 0){ toast("Enter an amount — use 0 if nothing was paid"); return; }
    if(!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(new Date(date+"T00:00:00").getTime())){ toast("Enter a valid payment date"); return; }
    const dup = findDuplicateCyclePayment(loan, date, editingPayment.index);
    if(dup){ toast(`This due cycle already has a payment logged (${fmtDate(dup.date)}) — edit that entry instead`); return; }
    entry.amount = amount;
    entry.date = date;
    entry.note = note;
    document.getElementById("edit-payment-backdrop").classList.remove("show");
    toast("Payment updated");
    renderAll();
  });

  /* ======================================================
     Capital & withdrawals
  ====================================================== */
  let editingCapitalIndex = -1;
  function openCapitalForm(index){
    editingCapitalIndex = index;
    const isEdit = index > -1;
    const c = isEdit ? business.capitalLog[index] : null;
    document.getElementById("ac-modal-title").textContent = isEdit ? "Edit capital entry" : "Add capital";
    document.getElementById("ac-modal-desc").textContent = isEdit ? "Update this capital record." : "Record new capital invested into the business.";
    document.getElementById("add-capital-save").textContent = isEdit ? "Save changes" : "Add capital";
    document.getElementById("ac-amount").value = c ? c.amount : "";
    document.getElementById("ac-date").value = c ? c.date : todayISO();
    document.getElementById("ac-note").value = c ? (c.note||"") : "";
    document.getElementById("add-capital-backdrop").classList.add("show");
  }
  document.getElementById("btn-add-capital").addEventListener("click", ()=>openCapitalForm(-1));
  document.getElementById("add-capital-cancel").addEventListener("click", ()=>document.getElementById("add-capital-backdrop").classList.remove("show"));
  document.getElementById("add-capital-save").addEventListener("click", ()=>{
    const amount = parseFloat(document.getElementById("ac-amount").value);
    const date = document.getElementById("ac-date").value || todayISO();
    const note = document.getElementById("ac-note").value.trim();
    if(!Number.isFinite(amount) || !amount || amount<=0){ toast("Enter a valid amount"); return; }
    if(editingCapitalIndex > -1){
      business.capitalLog[editingCapitalIndex] = {date, amount, note};
      toast("Capital entry updated");
    } else {
      business.capitalLog.unshift({date, amount, note});
      toast(`Added ${peso(amount)} in capital`);
    }
    document.getElementById("add-capital-backdrop").classList.remove("show");
    renderAll();
  });

  let editingWithdrawalIndex = -1;
  function openWithdrawForm(index){
    editingWithdrawalIndex = index;
    const isEdit = index > -1;
    const w = isEdit ? business.withdrawalLog[index] : null;
    document.getElementById("wd-modal-title").textContent = isEdit ? "Edit withdrawal" : "Withdraw funds";
    document.getElementById("wd-modal-desc").textContent = isEdit ? "Update this withdrawal record." : "Record a withdrawal of cash from the business.";
    document.getElementById("withdraw-save").textContent = isEdit ? "Save changes" : "Withdraw";
    document.getElementById("wd-amount").value = w ? w.amount : "";
    document.getElementById("wd-date").value = w ? w.date : todayISO();
    document.getElementById("wd-note").value = w ? (w.note||"") : "";
    document.getElementById("withdraw-backdrop").classList.add("show");
  }
  document.getElementById("btn-withdraw").addEventListener("click", ()=>openWithdrawForm(-1));
  document.getElementById("withdraw-cancel").addEventListener("click", ()=>document.getElementById("withdraw-backdrop").classList.remove("show"));
  document.getElementById("withdraw-save").addEventListener("click", ()=>{
    const amount = parseFloat(document.getElementById("wd-amount").value);
    const date = document.getElementById("wd-date").value || todayISO();
    const note = document.getElementById("wd-note").value.trim();
    if(!Number.isFinite(amount) || !amount || amount<=0){ toast("Enter a valid amount"); return; }

    // when checking available cash, exclude the entry being edited from the "already withdrawn" total
    const ag = aggregate();
    const currentAmt = editingWithdrawalIndex > -1 ? business.withdrawalLog[editingWithdrawalIndex].amount : 0;
    const availableForThis = ag.cashAvailable + currentAmt;
    if(amount > availableForThis){ toast("That's more than the cash currently available"); return; }

    if(editingWithdrawalIndex > -1){
      business.withdrawalLog[editingWithdrawalIndex] = {date, amount, note};
      toast("Withdrawal updated");
    } else {
      business.withdrawalLog.unshift({date, amount, note});
      toast(`Withdrew ${peso(amount)}`);
    }
    document.getElementById("withdraw-backdrop").classList.remove("show");
    renderAll();
  });

  function renderCapitalHistory(){
    const body = document.getElementById("capital-history-body");
    body.innerHTML = business.capitalLog.length ? business.capitalLog.map((c,i)=>`
      <tr>
        <td>${fmtDate(c.date)}</td><td>${peso(c.amount)}</td><td>${esc(c.note||"")}</td>
        <td style="white-space:nowrap; text-align:right;">
          <button class="fire-btn" title="Edit" data-cap-edit="${i}">✏️</button>
          <button class="fire-btn" title="Delete" data-cap-delete="${i}">🗑️</button>
        </td>
      </tr>`).join("") : `<tr><td colspan="4" style="text-align:center; color:var(--ink-soft); padding:14px;">No capital recorded yet</td></tr>`;
    body.querySelectorAll("[data-cap-edit]").forEach(btn=>{
      btn.addEventListener("click", ()=>{
        document.getElementById("capital-history-backdrop").classList.remove("show");
        openCapitalForm(parseInt(btn.dataset.capEdit,10));
      });
    });
    body.querySelectorAll("[data-cap-delete]").forEach(btn=>{
      btn.addEventListener("click", ()=>{
        const i = parseInt(btn.dataset.capDelete,10);
        const c = business.capitalLog[i];
        if(!window.confirm(`Delete this capital entry of ${peso(c.amount)}?`)) return;
        business.capitalLog.splice(i,1);
        toast("Capital entry deleted");
        renderCapitalHistory();
        renderAll();
      });
    });
  }
  document.getElementById("btn-capital-history").addEventListener("click", ()=>{
    renderCapitalHistory();
    document.getElementById("capital-history-backdrop").classList.add("show");
  });
  document.getElementById("capital-history-close").addEventListener("click", ()=>document.getElementById("capital-history-backdrop").classList.remove("show"));

  function renderWithdrawalHistory(){
    const body = document.getElementById("withdrawal-history-body");
    body.innerHTML = business.withdrawalLog.length ? business.withdrawalLog.map((w,i)=>`
      <tr>
        <td>${fmtDate(w.date)}</td><td>${peso(w.amount)}</td><td>${esc(w.note||"")}</td>
        <td style="white-space:nowrap; text-align:right;">
          <button class="fire-btn" title="Edit" data-wd-edit="${i}">✏️</button>
          <button class="fire-btn" title="Delete" data-wd-delete="${i}">🗑️</button>
        </td>
      </tr>`).join("") : `<tr><td colspan="4" style="text-align:center; color:var(--ink-soft); padding:14px;">No withdrawals recorded yet</td></tr>`;
    body.querySelectorAll("[data-wd-edit]").forEach(btn=>{
      btn.addEventListener("click", ()=>{
        document.getElementById("withdrawal-history-backdrop").classList.remove("show");
        openWithdrawForm(parseInt(btn.dataset.wdEdit,10));
      });
    });
    body.querySelectorAll("[data-wd-delete]").forEach(btn=>{
      btn.addEventListener("click", ()=>{
        const i = parseInt(btn.dataset.wdDelete,10);
        const w = business.withdrawalLog[i];
        if(!window.confirm(`Delete this withdrawal of ${peso(w.amount)}?`)) return;
        business.withdrawalLog.splice(i,1);
        toast("Withdrawal deleted");
        renderWithdrawalHistory();
        renderAll();
      });
    });
  }
  document.getElementById("btn-withdrawal-history").addEventListener("click", ()=>{
    renderWithdrawalHistory();
    document.getElementById("withdrawal-history-backdrop").classList.add("show");
  });
  document.getElementById("withdrawal-history-close").addEventListener("click", ()=>document.getElementById("withdrawal-history-backdrop").classList.remove("show"));

  /* ======================================================
     Toolbar: compounding toggle, export, backup, restore, password
  ====================================================== */
  let compoundingActive = true;
  document.getElementById("btn-compounding-toggle").addEventListener("click", ()=>{
    compoundingActive = !compoundingActive;
    const btn = document.getElementById("btn-compounding-toggle");
    const info = document.getElementById("compounding-info");
    if(compoundingActive){
      btn.textContent = "🔥 Compounding interest active";
      btn.classList.add("active-badge");
      info.style.display = "block";
    } else {
      btn.textContent = "🔥 Compounding interest paused";
      btn.classList.remove("active-badge");
      info.style.display = "none";
    }
    toast(compoundingActive ? "Compounding interest is active for Flexible loans" : "Note: Flexible loans still compound — this just hides the reminder banner");
  });

  function snapshotData(){
    yearBooks[currentYearBook] = currentSnapshotObject();
    return JSON.stringify({format:"td-microfinance-yearbooks-v1",currentYear:currentYearBook,yearBooks});
  }
  function applySnapshot(json){
    const data = typeof json === "string" ? JSON.parse(json) : json;
    if(data && data.format === "td-microfinance-yearbooks-v1" && data.yearBooks && typeof data.yearBooks === "object"){
      const entries = Object.entries(data.yearBooks);
      if(!entries.length || !entries.every(([y,d])=>/^20\d{2}$/.test(y) && validateSnapshot(d))) throw new Error("This yearly backup contains invalid records.");
      yearBooks = Object.fromEntries(entries.map(([y,d])=>[y,{...d,business:{...d.business,backupSnapshot:null}}]));
      currentYearBook = yearBooks[data.currentYear] ? data.currentYear : entries[0][0];
      const active = yearBooks[currentYearBook];
      business={...active.business,backupSnapshot:null}; borrowers=active.borrowers; loans=active.loans;
      borrowerSeq=Number(active.borrowerSeq); loanSeq=Number(active.loanSeq);
    } else {
      if(!validateSnapshot(data)) throw new Error("This file is not a valid TD Microfinance backup.");
      currentYearBook = String(new Date().getFullYear());
      yearBooks = {[currentYearBook]:{...data,business:{...data.business,backupSnapshot:null}}};
      business = {...data.business, backupSnapshot:null};
      borrowers = data.borrowers; loans = data.loans;
      borrowerSeq = Number(data.borrowerSeq); loanSeq = Number(data.loanSeq);
    }
    storageLoadFailed = false;
    renderYearBookSelector();
    renderAll();
  }

  document.getElementById("btn-export").addEventListener("click", ()=>{
    const blob = new Blob([snapshotData()], {type:"application/json"});
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `td-microfinance-export-${todayISO()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(()=>URL.revokeObjectURL(url), 1000);
    toast("Data exported");
  });

  document.getElementById("btn-backup").addEventListener("click", ()=>{
    business.backupSnapshot = snapshotData();
    toast("Backup saved for this session only — use Export for a permanent backup");
  });

  // Restore an exported JSON backup after validating its structure. A confirmation is
  // required because importing replaces the current records on this device.
  const importInput = document.createElement("input");
  importInput.type = "file"; importInput.accept = ".json,application/json";
  importInput.hidden = true; importInput.id = "import-backup-file";
  document.body.appendChild(importInput);
  const importButton = document.createElement("button");
  importButton.className = "pill-btn"; importButton.type = "button";
  importButton.textContent = "📂 Import backup";
  importButton.title = "Import a previously exported JSON backup";
  document.getElementById("btn-export").insertAdjacentElement("afterend", importButton);
  importButton.addEventListener("click", ()=>importInput.click());
  importInput.addEventListener("change", async ()=>{
    const file = importInput.files && importInput.files[0];
    if(!file) return;
    try{
      // File.text() is not consistently available in older iOS Safari versions.
      const text = typeof file.text === "function" ? await file.text() : await new Promise((resolve,reject)=>{
        const reader = new FileReader();
        reader.onload = ()=>resolve(String(reader.result || ""));
        reader.onerror = ()=>reject(new Error("Could not read the selected file. Save it to the Files app and try again."));
        reader.readAsText(file);
      });
      const data = JSON.parse(text);
      // Current exports use a year-books wrapper; legacy backups use a single snapshot.
      const isYearBooks = !!(data && data.format === "td-microfinance-yearbooks-v1" &&
        data.yearBooks && typeof data.yearBooks === "object");
      if(!isYearBooks && !validateSnapshot(data))
        throw new Error("The selected file is not a valid TD Microfinance backup.");
      if(!window.confirm("Importing this backup will replace all current borrowers, loans, payments, capital, and withdrawals on this device. Export your current data first if needed. Continue?")) return;
      // applySnapshot performs full validation of every year book before applying it.
      applySnapshot(data);
      saveData();
      renderAll();
      toast("Backup imported successfully");
    }catch(err){ toast(err && err.message ? err.message : "Could not import this backup file"); }
    finally{ importInput.value = ""; }
  });

  document.getElementById("btn-restore").addEventListener("click", ()=>{
    if(!business.backupSnapshot){ toast("No backup saved yet this session"); return; }
    document.getElementById("restore-backdrop").classList.add("show");
  });
  document.getElementById("restore-cancel").addEventListener("click", ()=>document.getElementById("restore-backdrop").classList.remove("show"));
  document.getElementById("restore-confirm").addEventListener("click", ()=>{
    const snap = business.backupSnapshot;
    try{
      applySnapshot(snap);
      business.backupSnapshot = snap; // keep it available after restore too
      document.getElementById("restore-backdrop").classList.remove("show");
      toast("Backup restored");
    }catch(err){ toast(err.message || "Backup could not be restored"); }
  });

  document.getElementById("btn-change-password").addEventListener("click", ()=>{
    document.getElementById("pw-new").value = "";
    document.getElementById("password-backdrop").classList.add("show");
  });
  document.getElementById("password-cancel").addEventListener("click", ()=>document.getElementById("password-backdrop").classList.remove("show"));
  document.getElementById("password-save").addEventListener("click", ()=>{
    const pw = document.getElementById("pw-new").value;
    if(!pw || pw.length < 4){ toast("Use at least 4 characters"); return; }
    if(!setStoredHash(hashPw(pw))) return;
    document.getElementById("password-backdrop").classList.remove("show");
    toast("Password updated — you'll need it next time you open the app");
  });

  /* ======================================================
     Persistent storage (this device only) + app lock
  ====================================================== */
  const LOCK_PW_KEY = "td_micro_pw_hash_v1";
  const LOCK_DATA_KEY = "td_micro_data_v1";
  let storageLoadFailed = false;

  function hashPw(pw){
    // Not cryptography — just enough to avoid storing the password in plain text.
    let h = 0;
    for(let i=0;i<pw.length;i++){ h = (h*31 + pw.charCodeAt(i)) | 0; }
    return String(h);
  }
  function getStoredHash(){
    try{ return localStorage.getItem(LOCK_PW_KEY); }catch(e){ return null; }
  }
  function setStoredHash(hash){
    try{
      localStorage.setItem(LOCK_PW_KEY, hash);
      if(localStorage.getItem(LOCK_PW_KEY) !== hash) throw new Error("Storage verification failed");
      return true;
    } catch(e) { return false; }
  }

  function saveData(){
    if(storageLoadFailed){
      toast("Saved data was not loaded safely. Import a valid backup before saving changes.");
      return false;
    }
    try{
      yearBooks[currentYearBook] = currentSnapshotObject();
      localStorage.setItem(LOCK_DATA_KEY, JSON.stringify({format:"td-microfinance-yearbooks-v1",currentYear:currentYearBook,yearBooks}));
      renderYearBookSelector();
      return true;
    }catch(e){
      toast("Save failed — storage may be full or unavailable. Export a backup now.");
      return false;
    }
  }
  function validateSnapshot(d){
    const validDate = v => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(new Date(v+"T00:00:00").getTime()) && toISO(new Date(v+"T00:00:00")) === v;
    const validMoney = v => Number.isFinite(Number(v)) && Number(v) >= 0;
    if(!d || typeof d !== "object" || !d.business || typeof d.business !== "object" ||
       !Array.isArray(d.business.capitalLog) || !Array.isArray(d.business.withdrawalLog) ||
       !Array.isArray(d.borrowers) || !Array.isArray(d.loans) ||
       !Number.isFinite(Number(d.borrowerSeq)) || !Number.isFinite(Number(d.loanSeq))) return false;
    if(!d.borrowers.every(b => b && typeof b.id === "string" && /^[A-Za-z0-9_-]+$/.test(b.id) && typeof b.name === "string" &&
      typeof b.phone === "string" && typeof b.address === "string" && typeof b.branch === "string")) return false;
    if(!d.business.capitalLog.every(x => x && validDate(x.date) && validMoney(x.amount))) return false;
    if(!d.business.withdrawalLog.every(x => x && validDate(x.date) && validMoney(x.amount))) return false;
    if(new Set(d.borrowers.map(b => b.id)).size !== d.borrowers.length || new Set(d.loans.map(l => l && l.loanId)).size !== d.loans.length) return false;
    return d.loans.every(l => l && d.borrowers.some(b => b.id === l.borrowerId) && typeof l.loanId === "string" && /^[A-Za-z0-9_-]+$/.test(l.loanId) && typeof l.borrowerId === "string" && /^[A-Za-z0-9_-]+$/.test(l.borrowerId) &&
      typeof l.purpose === "string" && ["flat","diminishing","flexible"].includes(l.type) &&
      Number.isFinite(Number(l.principal)) && Number(l.principal) >= 0 &&
      Number.isFinite(Number(l.rate)) && Number(l.rate) >= 0 &&
      Number.isFinite(Number(l.cycleDays)) && (Number(l.cycleDays) > 0 || (Number(l.cycleDays) === 0 && l.type === "flat")) && validDate(l.disbursedDate) &&
      (l.type === "flat" ? Number.isFinite(Number(l.term)) && Number(l.term) > 0 : (l.term === null || (Number.isFinite(Number(l.term)) && Number(l.term) > 0))) &&
      Array.isArray(l.ledger) && l.ledger.every(e => e && ["payment","adjustment"].includes(e.type) &&
        validDate(e.date) && validMoney(e.amount) && typeof (e.note || "") === "string"));
  }
  function loadData(){
    try{
      const raw = localStorage.getItem(LOCK_DATA_KEY);
      if(!raw) return false;
      const d = JSON.parse(raw);
      if(d && d.format === "td-microfinance-yearbooks-v1" && d.yearBooks && typeof d.yearBooks === "object"){
        const entries = Object.entries(d.yearBooks);
        if(!entries.length || !entries.every(([y,b])=>/^20\d{2}$/.test(y) && validateSnapshot(b))) throw new Error("Invalid yearly records");
        yearBooks = Object.fromEntries(entries);
        currentYearBook = yearBooks[d.currentYear] ? d.currentYear : entries[0][0];
        const active = yearBooks[currentYearBook];
        business={...active.business,backupSnapshot:null}; borrowers=active.borrowers; loans=active.loans;
        borrowerSeq=Number(active.borrowerSeq); loanSeq=Number(active.loanSeq);
      } else {
        if(!validateSnapshot(d)) { storageLoadFailed = true; toast("Saved data is invalid. Import a known-good backup before making changes."); return false; }
        // Migrate the existing single-year database into the current calendar year without changing its records.
        currentYearBook = String(new Date().getFullYear());
        yearBooks = {[currentYearBook]:{...d,business:{...d.business,backupSnapshot:null}}};
        business = {...d.business, backupSnapshot:null}; borrowers = d.borrowers; loans = d.loans;
        borrowerSeq = Number(d.borrowerSeq); loanSeq = Number(d.loanSeq);
      }
      renderYearBookSelector();
      return true;
    }catch(e){ storageLoadFailed = true; toast("Saved data could not be read. Import a known-good backup before making changes."); return false; }
  }

  function unlockApp(){
    document.getElementById("lock-overlay").style.display = "none";
  }

  function initLock(){
    const hash = getStoredHash();
    if(!hash){
      document.getElementById("lock-setup-view").style.display = "block";
      document.getElementById("lock-enter-view").style.display = "none";
      document.getElementById("lock-setup-pw1").focus();
    } else {
      document.getElementById("lock-setup-view").style.display = "none";
      document.getElementById("lock-enter-view").style.display = "block";
      document.getElementById("lock-enter-pw").focus();
    }
  }

  document.getElementById("lock-setup-save").addEventListener("click", ()=>{
    const pw1 = document.getElementById("lock-setup-pw1").value;
    const pw2 = document.getElementById("lock-setup-pw2").value;
    const err = document.getElementById("lock-setup-error");
    if(!pw1 || pw1.length < 4){ err.textContent = "Use at least 4 characters."; err.style.display = "block"; return; }
    if(pw1 !== pw2){ err.textContent = "Passwords don't match."; err.style.display = "block"; return; }
    err.style.display = "none";
    if(!setStoredHash(hashPw(pw1))){
      err.textContent = "Your browser blocked saving the password. Please use the included Start TD Microfinance Business.bat launcher, keep its black window open, then set the password again.";
      err.style.display = "block";
      return;
    }
    unlockApp();
    try { loadData(); renderAll(); } catch(e) { console.error("App load after password setup failed", e); }
    document.getElementById("lock-setup-pw1").value = "";
    document.getElementById("lock-setup-pw2").value = "";
  });

  function attemptUnlock(){
    const pw = document.getElementById("lock-enter-pw").value;
    const err = document.getElementById("lock-enter-error");
    if(hashPw(pw) === getStoredHash()){
      err.style.display = "none";
      unlockApp();
    } else {
      err.style.display = "block";
      document.getElementById("lock-enter-pw").value = "";
      document.getElementById("lock-enter-pw").focus();
    }
  }
  document.getElementById("lock-enter-unlock").addEventListener("click", attemptUnlock);
  document.getElementById("lock-enter-pw").addEventListener("keydown", (e)=>{ if(e.key === "Enter") attemptUnlock(); });

  document.getElementById("lock-forgot").addEventListener("click", ()=>{
    const ok = window.confirm("Resetting clears your password AND all saved data on this device (borrowers, loans, capital records). This can't be undone. Continue?");
    if(!ok) return;
    try{ localStorage.removeItem(LOCK_PW_KEY); localStorage.removeItem(LOCK_DATA_KEY); }catch(e){}
    location.reload();
  });

  /* ======================================================
     Calculator
  ====================================================== */
  let ccType = "flat";
  function updateCcTermVisibility(type){
    const isOpenEnded = type !== "flat";
    document.getElementById("cc-term-wrap").style.display = isOpenEnded ? "none" : "block";
    document.getElementById("cc-term-row").classList.toggle("single-col", isOpenEnded);
  }
  wireTypePills("cc-type", v=>{ ccType=v; updateCcTermVisibility(v); updateCalculator(); });
  updateCcTermVisibility(ccType);
  syncFlexibleFrequencyOptions();

  function simulateGeneric(principal, rate, term, cycleDays, type, startDate, excludeWeekends){
    const start = startDate || todayISO();
    const totalCycles = Math.max(1, Math.round(term/cycleDays));
    let schedule = [];
    if(type === "flat"){
      const totalInterest = principal*(rate/100)*totalCycles;
      const perInterest = totalInterest/totalCycles;
      const perPrincipal = principal/totalCycles;
      for(let i=1;i<=totalCycles;i++){
        schedule.push({
          cycle:i, date:toISO(addCycles(start, cycleDays, i, excludeWeekends)),
          principal:perPrincipal, interest:perInterest, totalDue:perPrincipal+perInterest,
          balanceAfter: Math.max(0, principal - perPrincipal*i)
        });
      }
      return {schedule, totalInterest, totalRepay: principal+totalInterest};
    }
    if(type === "diminishing"){
      let remaining = principal, totalInterest=0;
      const portion = principal/totalCycles;
      for(let i=1;i<=totalCycles;i++){
        const interest = remaining*(rate/100);
        totalInterest += interest;
        remaining = Math.max(0, remaining-portion);
        schedule.push({cycle:i, date:toISO(addCycles(start, cycleDays, i, excludeWeekends)), interest, balanceAfter:remaining});
      }
      return {schedule, totalInterest, totalRepay: principal+totalInterest};
    }
    // flexible
    let bal = principal, totalInterest=0;
    for(let i=1;i<=totalCycles;i++){
      const interest = bal*(rate/100);
      totalInterest += interest;
      bal += interest; // nothing paid during projection — full compounding view
      schedule.push({cycle:i, date:toISO(addCycles(start, cycleDays, i, excludeWeekends)), interest, balanceAfter:bal});
    }
    return {schedule, totalInterest, totalRepay: bal};
  }

  const OPEN_ENDED_PROJECTION_CYCLES = 12;

  function updateCalculator(){
    const amountInput = document.getElementById("cc-amount").value.trim();
    const rateInput = document.getElementById("cc-rate").value.trim();
    const termInput = document.getElementById("cc-term").value.trim();
    const amount = parseFloat(amountInput) || 0;
    const rate = parseFloat(rateInput) || 0;
    const cycleValue = parseInt(document.getElementById("cc-cycle").value,10);
    const cycleDays = Number.isFinite(cycleValue) ? cycleValue : 30;
    const isOpenEnded = ccType !== "flat";
    const term = isOpenEnded ? (cycleDays || 30)*OPEN_ENDED_PROJECTION_CYCLES : parseInt(termInput,10);
    document.getElementById("cc-type-hint").textContent = typeHint(ccType) + (isOpenEnded ? ` (showing the next ${OPEN_ENDED_PROJECTION_CYCLES} cycles as an example — it actually runs until paid off)` : "");
    const needsTerm = !isOpenEnded;
    if(!amountInput || amount < 500 || !rateInput || rate <= 0 || (needsTerm && (!termInput || !term || term <= 0))){
      document.getElementById("cc-schedule").innerHTML = "";
      document.getElementById("cc-total-interest").textContent = "—";
      document.getElementById("cc-total-repay").textContent = "—";
      return;
    }

    if(cycleDays === 0 && ccType !== "flat"){
      document.getElementById("cc-schedule").innerHTML = "";
      document.getElementById("cc-total-interest").textContent = "—";
      document.getElementById("cc-total-repay").textContent = "—";
      document.getElementById("cc-type-hint").textContent = "Flexible collection is available for flat-rate loans only.";
      return;
    }
    const ccSkip = cycleDays === 1 && (ccType === "flat" || document.getElementById("cc-skip-weekends").checked);
    let result;
    if(ccType === "flat"){
      const start = todayISO();
      const loanLike = {disbursedDate:start, term, cycleDays, excludeWeekends:ccSkip};
      const dates = flatInstallmentDates(loanLike);
      const totalInterest = amount * (rate/100) * flatInterestMonths(term, cycleDays, ccSkip);
      const perInterest = totalInterest / dates.length;
      const perPrincipal = amount / dates.length;
      result = {totalInterest, totalRepay:amount+totalInterest, schedule:dates.map((date,i)=>({cycle:i+1,date,principal:perPrincipal,interest:perInterest,totalDue:perPrincipal+perInterest,balanceAfter:Math.max(0,amount-perPrincipal*(i+1))}))};
    } else {
      result = simulateGeneric(amount, rate, term, cycleDays, ccType, undefined, ccSkip);
    }
    const isFlat = ccType === "flat";
    document.getElementById("cc-schedule-head").innerHTML = isFlat
      ? `<th>Next due</th><th>Capital</th><th>Interest</th><th>Total to collect</th><th>Balance after</th>`
      : `<th>Next due</th><th>Interest</th><th>Balance after</th>`;
    const body = document.getElementById("cc-schedule");
    body.innerHTML = result.schedule.map(s=> isFlat
      ? `<tr><td>${fmtDate(s.date)}</td><td>${peso(s.principal)}</td><td>${peso(s.interest)}</td><td><strong>${peso(s.totalDue)}</strong></td><td>${peso(s.balanceAfter)}</td></tr>`
      : `<tr><td>${fmtDate(s.date)}</td><td>${peso(s.interest)}</td><td>${s.balanceAfter!==null?peso(s.balanceAfter):"—"}</td></tr>`
    ).join("");
    document.getElementById("cc-total-interest").textContent = peso(result.totalInterest);
    document.getElementById("cc-total-repay").textContent = peso(result.totalRepay);
  }
  ["cc-amount","cc-rate","cc-term","cc-cycle","cc-skip-weekends"].forEach(id=>{
    document.getElementById(id).addEventListener("input", updateCalculator);
  });
  document.getElementById("cc-type-hint").textContent = typeHint(ccType);

  /* ======================================================
     PWA install + service worker (unchanged behaviour)
  ====================================================== */
  let deferredPrompt = null;
  window.addEventListener("beforeinstallprompt", (e)=>{
    e.preventDefault();
    deferredPrompt = e;
  });
  if("serviceWorker" in navigator){
    window.addEventListener("load", ()=>{
      navigator.serviceWorker.register("service-worker.js").catch(()=>{});
    });
  }

  /* ======================================================
     Init
  ====================================================== */
  loadData();
  renderAll();
  updateCalculator();
  initLock();

})();
