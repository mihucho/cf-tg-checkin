/** 内置模板目录：打包时由 esbuild 直接内联 JSON */
import genericDailyCheckin from "./generic-daily-checkin.json";
import twoLevelMenuCheckin from "./two-level-menu-checkin.json";
import randomGreeting from "./random-greeting.json";
import scoreRecord from "./score-record.json";
import groupCheckin from "./group-checkin.json";
import ladderMenuCheckin from "./ladder-menu-checkin.json";
import branchAlreadyChecked from "./branch-already-checked.json";
import numberKeypadCheckin from "./number-keypad-checkin.json";
import multiButtonReward from "./multi-button-reward.json";
import startOnlyCheckin from "./start-only-checkin.json";
import intervalReminder from "./interval-reminder.json";
import onceEventCheckin from "./once-event-checkin.json";
import retrySmartCheckin from "./retry-smart-checkin.json";
import balanceRecord from "./balance-record.json";
import branchFollowCheckin from "./branch-follow-checkin.json";
import levelRecord from "./level-record.json";
import buttonBranchReward from "./button-branch-reward.json";

export const BUILTIN_TEMPLATE_PACKAGES: unknown[] = [
  genericDailyCheckin,
  twoLevelMenuCheckin,
  randomGreeting,
  scoreRecord,
  groupCheckin,
  ladderMenuCheckin,
  branchAlreadyChecked,
  numberKeypadCheckin,
  multiButtonReward,
  startOnlyCheckin,
  intervalReminder,
  onceEventCheckin,
  retrySmartCheckin,
  balanceRecord,
  branchFollowCheckin,
  levelRecord,
  buttonBranchReward,
];
