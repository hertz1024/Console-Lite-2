import { formatClock, countdownRemaining } from '../common/format.js'
import { ATTENDANCE_LABELS } from '../common/i18n.js'
import { ATTENDANCE_STATUSES, calculateVoteTarget, computeAttendanceCounts } from '../common/voting.js'

const one = selector => document.querySelector(selector)
const all = selector => Array.from(document.querySelectorAll(selector))
const header = one('.header')
const delegates = ['中国', '巴西', '法国', '肯尼亚', '挪威', '墨西哥']

function initNavigation() {
  const menu = one('.menu')
  const navigation = all('#navigation a')
  const sections = navigation.map(link => one(link.hash))

  function toggleMenu(open) {
    header.classList.toggle('expanded', open)
    menu.setAttribute('aria-expanded', String(open))
    menu.querySelector('.material-icons').textContent = open ? 'close' : 'menu'
  }

  menu.addEventListener('click', () => {
    const open = !header.classList.contains('expanded')
    toggleMenu(open)
    if (open) navigation[0].focus({ preventScroll: true })
  })
  document.addEventListener('click', event => {
    if (header.classList.contains('expanded') && !menu.contains(event.target)) toggleMenu(false)
  })
  header.addEventListener('focusout', event => {
    if (event.relatedTarget && !header.contains(event.relatedTarget)) toggleMenu(false)
  })
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && header.classList.contains('expanded')) {
      toggleMenu(false)
      menu.focus()
    }
  })
  window.matchMedia('(max-width: 850px)').addEventListener('change', () => {
    toggleMenu(false)
  })

  function markSection() {
    const top = header.offsetHeight
    const atBottom = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2
    const positions = sections.map(section => section.getBoundingClientRect().top)
    let current = positions.findLastIndex(y => y <= top + 50)
    if (atBottom) {
      // On tall screens multiple anchors can share the same final scroll position.
      const target = navigation.findIndex(link => link.hash === location.hash)
      const visible = target >= 0 && positions[target] >= top - 2 && positions[target] < window.innerHeight
      current = visible ? target : sections.length - 1
    }
    navigation.forEach((link, index) => {
      if (index === Math.max(0, current)) link.setAttribute('aria-current', 'location')
      else link.removeAttribute('aria-current')
    })
  }
  window.addEventListener('scroll', markSection, { passive: true })
  window.addEventListener('resize', markSection)
  window.addEventListener('hashchange', markSection)
  markSection()
}

function initDialogs() {
  const guide = one('#guide')
  const preview = one('#preview')
  const downloads = one('#downloads')
  const screens = all('[data-screen]')
  const switchScreen = one('#switch-screen')

  function openDialog(dialog) {
    dialog.showModal()
    dialog.scrollTop = 0
  }

  one('[data-guide]').addEventListener('click', () => openDialog(guide))

  for (const link of all('[data-client]')) {
    link.addEventListener('click', event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
      event.preventDefault()
      const client = link.dataset.client
      one('#download-title').textContent = client === 'local' ? '下载本地版' : '下载 Cloud 版'
      for (const list of all('[data-installers]')) list.hidden = list.dataset.installers !== client
      openDialog(downloads)
    })
  }

  function displayScreen(screen) {
    const other = screens.find(item => item !== screen)
    one('#preview-title').textContent = screen.dataset.screen
    one('.preview-image').replaceChildren(screen.querySelector('img').cloneNode())
    switchScreen.textContent = '查看' + other.dataset.screen
    switchScreen.onclick = () => displayScreen(other)
  }
  for (const screen of screens) {
    screen.addEventListener('click', () => {
      displayScreen(screen)
      openDialog(preview)
    })
  }
  for (const dialog of [guide, preview, downloads]) {
    dialog.querySelector('.close').addEventListener('click', () => dialog.close())
    dialog.addEventListener('click', event => {
      if (event.target === dialog) dialog.close()
    })
  }
}

function initTabs() {
  const tabs = all('[role=tab]')
  function selectTab(tab) {
    for (const item of tabs) {
      const active = item === tab
      item.setAttribute('aria-selected', String(active))
      item.tabIndex = active ? 0 : -1
      document.getElementById(item.getAttribute('aria-controls')).hidden = !active
    }
    const { top, bottom } = one('#demo').getBoundingClientRect()
    if (top < header.offsetHeight || bottom > window.innerHeight) {
      window.scrollTo({ top: window.scrollY + top - header.offsetHeight })
    }
  }
  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => selectTab(tab))
    tab.addEventListener('keydown', event => {
      const targets = {
        ArrowLeft: (index + tabs.length - 1) % tabs.length,
        ArrowRight: (index + 1) % tabs.length,
        Home: 0, End: tabs.length - 1,
      }
      const target = tabs[targets[event.key]]
      if (!target) return
      event.preventDefault()
      target.focus({ preventScroll: true })
      selectTab(target)
    })
  })
}

// All five examples are local to this page. No meeting or participant data is requested.
function initAttendance() {
  const seats = delegates.map((name, i) => ({
    name, status: ['voting', 'present', 'present', 'absent', 'present', 'present'][i],
  }))
  function displayCounts() {
    const counts = computeAttendanceCounts(seats)
    one('#present').textContent = counts.presentCount + ' / ' + counts.seatCount
    one('#majority').textContent = counts.simpleMajority
    one('#two-thirds').textContent = counts.twoThirds
  }
  for (const seat of seats) {
    const label = document.createElement('label')
    label.textContent = seat.name
    const select = document.createElement('select')
    for (const status of ATTENDANCE_STATUSES) {
      select.add(new Option(ATTENDANCE_LABELS[status], status))
    }
    select.value = seat.status
    select.addEventListener('change', () => {
      seat.status = select.value
      displayCounts()
    })
    label.append(select)
    one('#roster').append(label)
  }
  displayCounts()
}

function initSpeakers() {
  let speaker = 0
  function showQueue() {
    one('#queue').replaceChildren(...delegates.map((name, index) => {
      const item = document.createElement('li')
      const state = document.createElement('span')
      item.textContent = name
      state.textContent = index < speaker ? '已发言' : index === speaker ? '正在发言' :
        index === speaker + 1 ? '下一位' : '等待发言'
      if (index === speaker) item.setAttribute('aria-current', 'true')
      item.append(state)
      return item
    }))
    one('#next').textContent = speaker === delegates.length ? '发言结束' :
      speaker === delegates.length - 1 ? '结束发言' : '下一位'
    one('#next').disabled = speaker === delegates.length
    one('#first').disabled = !speaker
  }
  one('#next').addEventListener('click', () => { speaker++; showQueue() })
  one('#first').addEventListener('click', () => { speaker = 0; showQueue() })
  showQueue()
}

function initTimer() {
  const durationButtons = all('#durations button')
  let duration = 90_000
  let remaining = duration
  let deadline = null
  let interval
  function displayTime() {
    remaining = countdownRemaining(remaining, deadline, performance.now())
    if (!remaining) {
      clearInterval(interval)
      deadline = null
    }
    const running = deadline !== null
    one('#digits').textContent = formatClock(remaining)
    one('#remaining').value = remaining / 1000
    const status = running ? '计时中' : remaining === duration ? '就绪' : remaining ? '已暂停' : '时间到'
    if (one('#clock-status').textContent === status) return
    one('#clock-status').textContent = status
    one('#start-label').textContent = running ? '暂停' : remaining === duration ? '开始' : remaining ? '继续' : '重新开始'
    one('#start .material-icons').textContent = running ? 'pause' : 'play_arrow'
    durationButtons.forEach(button => { button.disabled = running })
  }
  function pauseTimer() {
    remaining = countdownRemaining(remaining, deadline, performance.now())
    clearInterval(interval)
    deadline = null
    displayTime()
  }
  function resetTimer() {
    clearInterval(interval)
    deadline = null
    remaining = duration
    one('#remaining').max = duration / 1000
    displayTime()
  }
  for (const button of durationButtons) {
    button.addEventListener('click', () => {
      duration = Number(button.dataset.seconds) * 1000
      durationButtons.forEach(item => item.setAttribute('aria-pressed', String(item === button)))
      resetTimer()
    })
  }
  one('#start').addEventListener('click', () => {
    if (deadline !== null) return pauseTimer()
    if (!remaining) remaining = duration
    deadline = performance.now() + remaining
    interval = setInterval(displayTime, 200)
    displayTime()
  })
  one('#reset').addEventListener('click', resetTimer)
}

function initFiles() {
  const pages = [
    ['海洋塑料污染防治', '建议沿海城市共同建立海洋垃圾监测网络，定期发布采样结果。'],
    ['区域合作', '邀请各成员共享沿岸清理经验，协调河口与近海水域的监测工作。'],
    ['后续行动', '请各工作组在下一次会议前提交试点地区名单与监测计划。'],
  ]
  let page = 0
  function showPage() {
    one('#paper-title').textContent = pages[page][0]
    one('#paper-content').textContent = pages[page][1]
    one('#pages').textContent = (page + 1) + ' / ' + pages.length
    one('#prev-page').disabled = page === 0
    one('#next-page').disabled = page === pages.length - 1
  }
  one('#prev-page').addEventListener('click', () => { page--; showPage() })
  one('#next-page').addEventListener('click', () => { page++; showPage() })
  showPage()
}

function initVote() {
  const choices = all('#choices button')
  function displayVote(answer) {
    const tally = { yes: 2, no: 2, abstain: 1 }
    if (answer) tally[answer]++
    for (const choice of choices) {
      const value = choice.dataset.answer
      choice.setAttribute('aria-pressed', String(value === answer))
      document.getElementById(value).textContent = tally[value]
    }
    const target = calculateVoteTarget('voting-majority', tally, delegates.length)
    one('#ballots').textContent = answer ? '6 / 6 已投票' : '5 / 6 已投票'
    const outcome = tally.yes >= target ? '已达到门槛' : '未达到门槛'
    one('#result').textContent = '通过需 ' + target + ' 票赞成，' + (answer ? outcome : '等待你投票')
  }
  for (const choice of choices) {
    choice.addEventListener('click', () => displayVote(choice.dataset.answer))
  }
  displayVote()
}

initNavigation()
initDialogs()
initTabs()
initAttendance()
initSpeakers()
initTimer()
initFiles()
initVote()
