'use strict';
const mongoose = require('mongoose');

/**
 * Validates and normalizes IANA timezone string. Defaults to 'UTC' if invalid.
 */
function normalizeTimezone(tz) {
  if (!tz || typeof tz !== 'string') return 'UTC';
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz.trim() });
    return tz.trim();
  } catch (_) {
    return 'UTC';
  }
}

/**
 * Formats a Date in a specific timezone as YYYY-MM-DD.
 */
function formatDateInTimezone(date, timezone) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  return formatter.format(date); // en-CA gives YYYY-MM-DD
}

/**
 * Parses YYYY-MM-DD in the context of a given timezone and returns start & end UTC Dates.
 */
function getUtcRangeForDateString(dateStr, timezone) {
  // Approximate safe bounds for query, +/ - 36 hours from UTC midpoint
  const [y, m, d] = dateStr.split('-').map(Number);
  const startUtc = new Date(Date.UTC(y, m - 1, d - 1, 0, 0, 0));
  const endUtc = new Date(Date.UTC(y, m - 1, d + 1, 23, 59, 59, 999));
  return { startUtc, endUtc };
}

/**
 * Generates an array of date strings between start and end (inclusive)
 */
function generateDateSequence(startDateStr, endDateStr) {
  const dates = [];
  const curr = new Date(startDateStr + 'T00:00:00Z');
  const end = new Date(endDateStr + 'T00:00:00Z');
  while (curr <= end) {
    dates.push(curr.toISOString().slice(0, 10));
    curr.setUTCDate(curr.getUTCDate() + 1);
  }
  return dates;
}

/**
 * Computes consecutive streaks given a list of unique practice date strings (YYYY-MM-DD).
 */
function computeStreaks(distinctDatesAsc, todayStr, yesterdayStr) {
  if (!distinctDatesAsc || distinctDatesAsc.length === 0) {
    return { currentStreak: 0, longestStreak: 0, practicedToday: false, lastPracticeDate: null };
  }

  const dateSet = new Set(distinctDatesAsc);
  const practicedToday = dateSet.has(todayStr);
  const lastPracticeDate = distinctDatesAsc[distinctDatesAsc.length - 1];

  // Calculate current streak:
  // If practiced today, start counting back from today.
  // If not practiced today but practiced yesterday, streak is alive from yesterday.
  // Otherwise, streak is 0.
  let currentStreak = 0;
  let checkDate = practicedToday ? todayStr : (dateSet.has(yesterdayStr) ? yesterdayStr : null);

  if (checkDate) {
    let cursor = new Date(checkDate + 'T00:00:00Z');
    while (true) {
      const s = cursor.toISOString().slice(0, 10);
      if (dateSet.has(s)) {
        currentStreak++;
        cursor.setUTCDate(cursor.getUTCDate() - 1);
      } else {
        break;
      }
    }
  }

  // Calculate longest streak across all recorded history
  let longestStreak = 0;
  let running = 0;
  let prevDate = null;

  for (const dStr of distinctDatesAsc) {
    const curDate = new Date(dStr + 'T00:00:00Z');
    if (!prevDate) {
      running = 1;
    } else {
      const diffDays = Math.round((curDate - prevDate) / (1000 * 60 * 60 * 24));
      if (diffDays === 1) {
        running++;
      } else if (diffDays > 1) {
        running = 1;
      }
    }
    if (running > longestStreak) longestStreak = running;
    prevDate = curDate;
  }

  return {
    currentStreak,
    longestStreak,
    practicedToday,
    lastPracticeDate
  };
}

/**
 * Service to aggregate daily, weekly, monthly progress and learning reports.
 */
class AnalyticsService {
  constructor(SessionModel) {
    this.Session = SessionModel;
  }

  /**
   * GET /api/progress/daily
   */
  async getDailyProgress(userId, options = {}) {
    const tz = normalizeTimezone(options.timezone);
    const now = new Date();
    const todayStr = formatDateInTimezone(now, tz);

    let startDateStr = '';
    let endDateStr = todayStr;

    const range = String(options.range || '7d').toLowerCase();
    if (range === 'custom' && options.startDate && options.endDate) {
      startDateStr = String(options.startDate).slice(0, 10);
      endDateStr = String(options.endDate).slice(0, 10);
      if (startDateStr > endDateStr) {
        const tmp = startDateStr;
        startDateStr = endDateStr;
        endDateStr = tmp;
      }
    } else {
      let days = 7;
      if (range === '30d') days = 30;
      else if (range === '90d') days = 90;
      else if (range === '180d' || range === '6m') days = 180;

      const startDateObj = new Date(now);
      startDateObj.setDate(startDateObj.getDate() - (days - 1));
      startDateStr = formatDateInTimezone(startDateObj, tz);
    }

    const dateList = generateDateSequence(startDateStr, endDateStr);
    const startUtc = new Date(startDateStr + 'T00:00:00.000Z');
    startUtc.setUTCDate(startUtc.getUTCDate() - 2); // Buffer for timezone offset
    const endUtc = new Date(endDateStr + 'T23:59:59.999Z');
    endUtc.setUTCDate(endUtc.getUTCDate() + 2);

    const userObjectId = new mongoose.Types.ObjectId(userId);

    const pipeline = [
      {
        $match: {
          userId: userObjectId,
          startTime: { $gte: startUtc, $lte: endUtc }
        }
      },
      {
        $project: {
          dateStr: { $dateToString: { date: '$startTime', timezone: tz, format: '%Y-%m-%d' } },
          durationSeconds: { $ifNull: ['$durationSeconds', { $multiply: ['$minutes', 60] }] },
          completed: { $eq: ['$completed', true] },
          grammarScore: '$grammarScore',
          vocabularyScore: '$vocabularyScore',
          fluencyScore: '$fluencyScore',
          communicationScore: '$communicationScore',
          overallScore: '$overallScore'
        }
      },
      {
        $match: {
          dateStr: { $gte: startDateStr, $lte: endDateStr }
        }
      },
      {
        $group: {
          _id: '$dateStr',
          totalDurationSeconds: { $sum: '$durationSeconds' },
          totalSessions: { $sum: 1 },
          completedSessions: { $sum: { $cond: ['$completed', 1, 0] } },
          grammarScore: {
            $avg: {
              $cond: [
                { $and: ['$completed', { $ne: ['$grammarScore', null] }] },
                '$grammarScore',
                '$$REMOVE'
              ]
            }
          },
          vocabularyScore: {
            $avg: {
              $cond: [
                { $and: ['$completed', { $ne: ['$vocabularyScore', null] }] },
                '$vocabularyScore',
                '$$REMOVE'
              ]
            }
          },
          fluencyScore: {
            $avg: {
              $cond: [
                { $and: ['$completed', { $ne: ['$fluencyScore', null] }] },
                '$fluencyScore',
                '$$REMOVE'
              ]
            }
          },
          communicationScore: {
            $avg: {
              $cond: [
                { $and: ['$completed', { $ne: ['$communicationScore', null] }] },
                '$communicationScore',
                '$$REMOVE'
              ]
            }
          },
          overallScore: {
            $avg: {
              $cond: [
                { $and: ['$completed', { $ne: ['$overallScore', null] }] },
                '$overallScore',
                '$$REMOVE'
              ]
            }
          }
        }
      }
    ];

    const records = await this.Session.aggregate(pipeline);
    const recordsMap = new Map();
    for (const r of records) {
      recordsMap.set(r._id, r);
    }

    let totalDurationSeconds = 0;
    let totalCompletedSessions = 0;
    let daysWithPractice = 0;
    let overallScoreSum = 0;
    let overallScoreDays = 0;

    const dailyData = dateList.map(dateStr => {
      const rec = recordsMap.get(dateStr);
      if (rec && rec.totalSessions > 0) {
        const durSec = rec.totalDurationSeconds || 0;
        totalDurationSeconds += durSec;
        totalCompletedSessions += rec.completedSessions || 0;
        daysWithPractice++;

        const ovr = rec.overallScore != null ? Math.round(rec.overallScore * 10) / 10 : null;
        if (ovr != null) {
          overallScoreSum += ovr;
          overallScoreDays++;
        }

        return {
          date: dateStr,
          grammarScore: rec.grammarScore != null ? Math.round(rec.grammarScore * 10) / 10 : null,
          vocabularyScore: rec.vocabularyScore != null ? Math.round(rec.vocabularyScore * 10) / 10 : null,
          fluencyScore: rec.fluencyScore != null ? Math.round(rec.fluencyScore * 10) / 10 : null,
          communicationScore: rec.communicationScore != null ? Math.round(rec.communicationScore * 10) / 10 : null,
          overallScore: ovr,
          durationSeconds: durSec,
          durationMinutes: Math.round((durSec / 60) * 10) / 10,
          completedSessions: rec.completedSessions || 0,
          totalSessions: rec.totalSessions || 0,
          hasPractice: true
        };
      }

      // Day without practice - genuine zero activity, null scores (never fake data)
      return {
        date: dateStr,
        grammarScore: null,
        vocabularyScore: null,
        fluencyScore: null,
        communicationScore: null,
        overallScore: null,
        durationSeconds: 0,
        durationMinutes: 0,
        completedSessions: 0,
        totalSessions: 0,
        hasPractice: false
      };
    });

    return {
      success: true,
      range,
      startDate: startDateStr,
      endDate: endDateStr,
      timezone: tz,
      summary: {
        totalDays: dateList.length,
        daysWithPractice,
        totalSpeakingSeconds: totalDurationSeconds,
        totalSpeakingMinutes: Math.round((totalDurationSeconds / 60) * 10) / 10,
        totalCompletedSessions,
        averageOverallScore: overallScoreDays > 0 ? Math.round((overallScoreSum / overallScoreDays) * 10) / 10 : null
      },
      daily: dailyData
    };
  }

  /**
   * GET /api/progress/weekly
   */
  async getWeeklyProgress(userId, options = {}) {
    const tz = normalizeTimezone(options.timezone);
    const userObjectId = new mongoose.Types.ObjectId(userId);

    const pipeline = [
      {
        $match: {
          userId: userObjectId
        }
      },
      {
        $project: {
          yearWeek: { $dateToString: { date: '$startTime', timezone: tz, format: '%G-W%V' } },
          startTime: 1,
          durationSeconds: { $ifNull: ['$durationSeconds', { $multiply: ['$minutes', 60] }] },
          completed: { $eq: ['$completed', true] },
          grammarScore: '$grammarScore',
          vocabularyScore: '$vocabularyScore',
          fluencyScore: '$fluencyScore',
          communicationScore: '$communicationScore',
          overallScore: '$overallScore'
        }
      },
      {
        $group: {
          _id: '$yearWeek',
          earliestDate: { $min: '$startTime' },
          totalDurationSeconds: { $sum: '$durationSeconds' },
          totalSessions: { $sum: 1 },
          completedSessions: { $sum: { $cond: ['$completed', 1, 0] } },
          grammarScore: {
            $avg: {
              $cond: [
                { $and: ['$completed', { $ne: ['$grammarScore', null] }] },
                '$grammarScore',
                '$$REMOVE'
              ]
            }
          },
          vocabularyScore: {
            $avg: {
              $cond: [
                { $and: ['$completed', { $ne: ['$vocabularyScore', null] }] },
                '$vocabularyScore',
                '$$REMOVE'
              ]
            }
          },
          fluencyScore: {
            $avg: {
              $cond: [
                { $and: ['$completed', { $ne: ['$fluencyScore', null] }] },
                '$fluencyScore',
                '$$REMOVE'
              ]
            }
          },
          communicationScore: {
            $avg: {
              $cond: [
                { $and: ['$completed', { $ne: ['$communicationScore', null] }] },
                '$communicationScore',
                '$$REMOVE'
              ]
            }
          },
          overallScore: {
            $avg: {
              $cond: [
                { $and: ['$completed', { $ne: ['$overallScore', null] }] },
                '$overallScore',
                '$$REMOVE'
              ]
            }
          }
        }
      },
      { $sort: { _id: 1 } },
      { $limit: 26 }
    ];

    const weeks = await this.Session.aggregate(pipeline);
    return {
      success: true,
      timezone: tz,
      weeks: weeks.map(w => ({
        weekKey: w._id,
        weekLabel: `Week ${w._id.split('-W')[1] || w._id}`,
        totalDurationSeconds: w.totalDurationSeconds,
        totalDurationMinutes: Math.round((w.totalDurationSeconds / 60) * 10) / 10,
        completedSessions: w.completedSessions,
        totalSessions: w.totalSessions,
        overallScore: w.overallScore != null ? Math.round(w.overallScore * 10) / 10 : null,
        grammarScore: w.grammarScore != null ? Math.round(w.grammarScore * 10) / 10 : null,
        vocabularyScore: w.vocabularyScore != null ? Math.round(w.vocabularyScore * 10) / 10 : null,
        fluencyScore: w.fluencyScore != null ? Math.round(w.fluencyScore * 10) / 10 : null,
        communicationScore: w.communicationScore != null ? Math.round(w.communicationScore * 10) / 10 : null
      }))
    };
  }

  /**
   * GET /api/progress/monthly
   */
  async getMonthlyProgress(userId, options = {}) {
    const tz = normalizeTimezone(options.timezone);
    const userObjectId = new mongoose.Types.ObjectId(userId);

    const pipeline = [
      {
        $match: {
          userId: userObjectId
        }
      },
      {
        $project: {
          yearMonth: { $dateToString: { date: '$startTime', timezone: tz, format: '%Y-%m' } },
          durationSeconds: { $ifNull: ['$durationSeconds', { $multiply: ['$minutes', 60] }] },
          completed: { $eq: ['$completed', true] },
          grammarScore: '$grammarScore',
          vocabularyScore: '$vocabularyScore',
          fluencyScore: '$fluencyScore',
          communicationScore: '$communicationScore',
          overallScore: '$overallScore'
        }
      },
      {
        $group: {
          _id: '$yearMonth',
          totalDurationSeconds: { $sum: '$durationSeconds' },
          totalSessions: { $sum: 1 },
          completedSessions: { $sum: { $cond: ['$completed', 1, 0] } },
          grammarScore: {
            $avg: {
              $cond: [
                { $and: ['$completed', { $ne: ['$grammarScore', null] }] },
                '$grammarScore',
                '$$REMOVE'
              ]
            }
          },
          vocabularyScore: {
            $avg: {
              $cond: [
                { $and: ['$completed', { $ne: ['$vocabularyScore', null] }] },
                '$vocabularyScore',
                '$$REMOVE'
              ]
            }
          },
          fluencyScore: {
            $avg: {
              $cond: [
                { $and: ['$completed', { $ne: ['$fluencyScore', null] }] },
                '$fluencyScore',
                '$$REMOVE'
              ]
            }
          },
          communicationScore: {
            $avg: {
              $cond: [
                { $and: ['$completed', { $ne: ['$communicationScore', null] }] },
                '$communicationScore',
                '$$REMOVE'
              ]
            }
          },
          overallScore: {
            $avg: {
              $cond: [
                { $and: ['$completed', { $ne: ['$overallScore', null] }] },
                '$overallScore',
                '$$REMOVE'
              ]
            }
          }
        }
      },
      { $sort: { _id: 1 } },
      { $limit: 24 }
    ];

    const months = await this.Session.aggregate(pipeline);
    return {
      success: true,
      timezone: tz,
      months: months.map(m => {
        const [yr, mo] = m._id.split('-');
        const d = new Date(Date.UTC(Number(yr), Number(mo) - 1, 1));
        const monthLabel = d.toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
        return {
          monthKey: m._id,
          monthLabel,
          totalDurationSeconds: m.totalDurationSeconds,
          totalDurationMinutes: Math.round((m.totalDurationSeconds / 60) * 10) / 10,
          completedSessions: m.completedSessions,
          totalSessions: m.totalSessions,
          overallScore: m.overallScore != null ? Math.round(m.overallScore * 10) / 10 : null,
          grammarScore: m.grammarScore != null ? Math.round(m.grammarScore * 10) / 10 : null,
          vocabularyScore: m.vocabularyScore != null ? Math.round(m.vocabularyScore * 10) / 10 : null,
          fluencyScore: m.fluencyScore != null ? Math.round(m.fluencyScore * 10) / 10 : null,
          communicationScore: m.communicationScore != null ? Math.round(m.communicationScore * 10) / 10 : null
        };
      })
    };
  }

  /**
   * GET /api/progress/streak
   */
  async getStreak(userId, options = {}) {
    const tz = normalizeTimezone(options.timezone);
    const now = new Date();
    const todayStr = formatDateInTimezone(now, tz);
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    const yesterdayStr = formatDateInTimezone(yesterday, tz);

    const userObjectId = new mongoose.Types.ObjectId(userId);

    const datesAggregation = await this.Session.aggregate([
      {
        $match: {
          userId: userObjectId
        }
      },
      {
        $group: {
          _id: { $dateToString: { date: '$startTime', timezone: tz, format: '%Y-%m-%d' } }
        }
      },
      { $sort: { _id: 1 } }
    ]);

    const distinctDates = datesAggregation.map(d => d._id);
    const streakInfo = computeStreaks(distinctDates, todayStr, yesterdayStr);

    return {
      success: true,
      timezone: tz,
      currentStreak: streakInfo.currentStreak,
      longestStreak: streakInfo.longestStreak,
      totalPracticeDays: distinctDates.length,
      practicedToday: streakInfo.practicedToday,
      lastPracticeDate: streakInfo.lastPracticeDate
    };
  }

  /**
   * GET /api/progress/activity (GitHub-style calendar data)
   */
  async getActivity(userId, options = {}) {
    const tz = normalizeTimezone(options.timezone);
    const now = new Date();
    const todayStr = formatDateInTimezone(now, tz);

    // Past 365 days
    const startDateObj = new Date(now);
    startDateObj.setDate(startDateObj.getDate() - 364);
    const startDateStr = formatDateInTimezone(startDateObj, tz);

    const dateList = generateDateSequence(startDateStr, todayStr);
    const startUtc = new Date(startDateStr + 'T00:00:00.000Z');
    startUtc.setUTCDate(startUtc.getUTCDate() - 2);

    const userObjectId = new mongoose.Types.ObjectId(userId);

    const records = await this.Session.aggregate([
      {
        $match: {
          userId: userObjectId,
          startTime: { $gte: startUtc }
        }
      },
      {
        $project: {
          dateStr: { $dateToString: { date: '$startTime', timezone: tz, format: '%Y-%m-%d' } },
          durationSeconds: { $ifNull: ['$durationSeconds', { $multiply: ['$minutes', 60] }] },
          completed: { $eq: ['$completed', true] }
        }
      },
      {
        $match: {
          dateStr: { $gte: startDateStr, $lte: todayStr }
        }
      },
      {
        $group: {
          _id: '$dateStr',
          totalDurationSeconds: { $sum: '$durationSeconds' },
          totalSessions: { $sum: 1 },
          completedSessions: { $sum: { $cond: ['$completed', 1, 0] } }
        }
      }
    ]);

    const recordMap = new Map();
    for (const r of records) recordMap.set(r._id, r);

    let totalMinutes = 0;
    let totalSessions = 0;
    let completedSessions = 0;
    let activeDays = 0;

    const days = dateList.map(dateStr => {
      const rec = recordMap.get(dateStr);
      if (rec && rec.totalSessions > 0) {
        const mins = Math.round((rec.totalDurationSeconds || 0) / 60);
        totalMinutes += mins;
        totalSessions += rec.totalSessions;
        completedSessions += rec.completedSessions;
        activeDays++;

        // Intensity: 0 (0m), 1 (1-4m), 2 (5-9m), 3 (10-19m), 4 (20m+)
        let intensity = 1;
        if (mins >= 20) intensity = 4;
        else if (mins >= 10) intensity = 3;
        else if (mins >= 5) intensity = 2;

        return {
          date: dateStr,
          practiceMinutes: mins,
          durationSeconds: rec.totalDurationSeconds || 0,
          completedSessions: rec.completedSessions || 0,
          totalSessions: rec.totalSessions || 0,
          intensity
        };
      }

      // No practice: 0 activity, never fake numbers
      return {
        date: dateStr,
        practiceMinutes: 0,
        durationSeconds: 0,
        completedSessions: 0,
        totalSessions: 0,
        intensity: 0
      };
    });

    const streakRes = await this.getStreak(userId, { timezone: tz });

    return {
      success: true,
      timezone: tz,
      summary: {
        totalDaysPracticed: activeDays,
        totalPracticeMinutes: totalMinutes,
        totalSessions,
        completedSessions,
        currentStreak: streakRes.currentStreak,
        longestStreak: streakRes.longestStreak
      },
      days
    };
  }

  /**
   * GET /api/progress/comparison
   */
  async getComparison(userId, options = {}) {
    const tz = normalizeTimezone(options.timezone);
    const now = new Date();
    const todayStr = formatDateInTimezone(now, tz);

    const yesterdayObj = new Date(now);
    yesterdayObj.setDate(yesterdayObj.getDate() - 1);
    const yesterdayStr = formatDateInTimezone(yesterdayObj, tz);

    const thisWeekStartObj = new Date(now);
    thisWeekStartObj.setDate(thisWeekStartObj.getDate() - 6);
    const thisWeekStartStr = formatDateInTimezone(thisWeekStartObj, tz);

    const prevWeekStartObj = new Date(now);
    prevWeekStartObj.setDate(prevWeekStartObj.getDate() - 13);
    const prevWeekStartStr = formatDateInTimezone(prevWeekStartObj, tz);

    const prevWeekEndObj = new Date(now);
    prevWeekEndObj.setDate(prevWeekEndObj.getDate() - 7);
    const prevWeekEndStr = formatDateInTimezone(prevWeekEndObj, tz);

    const monthStartObj = new Date(now);
    monthStartObj.setDate(monthStartObj.getDate() - 29);
    const monthStartStr = formatDateInTimezone(monthStartObj, tz);

    const userObjectId = new mongoose.Types.ObjectId(userId);

    const minUtc = new Date(prevWeekStartStr + 'T00:00:00Z');
    minUtc.setUTCDate(minUtc.getUTCDate() - 2);

    const sessions = await this.Session.aggregate([
      {
        $match: {
          userId: userObjectId,
          completed: true,
          overallScore: { $ne: null },
          startTime: { $gte: minUtc }
        }
      },
      {
        $project: {
          dateStr: { $dateToString: { date: '$startTime', timezone: tz, format: '%Y-%m-%d' } },
          overallScore: 1
        }
      }
    ]);

    const todayScores = [];
    const yesterdayScores = [];
    const thisWeekScores = [];
    const prevWeekScores = [];
    const monthScores = [];

    for (const s of sessions) {
      const score = s.overallScore;
      const d = s.dateStr;

      if (d === todayStr) todayScores.push(score);
      if (d === yesterdayStr) yesterdayScores.push(score);
      if (d >= thisWeekStartStr && d <= todayStr) thisWeekScores.push(score);
      if (d >= prevWeekStartStr && d <= prevWeekEndStr) prevWeekScores.push(score);
      if (d >= monthStartStr && d <= todayStr) monthScores.push(score);
    }

    const avg = arr => arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10 : null;

    const todayAvg = avg(todayScores);
    const yesterdayAvg = avg(yesterdayScores);
    const thisWeekAvg = avg(thisWeekScores);
    const prevWeekAvg = avg(prevWeekScores);
    const monthAvg = avg(monthScores);

    // Calculate genuine improvement percentage based on actual available data
    let improvementPercentage = null;
    let comparisonBasis = null;
    let sufficientData = false;
    let message = 'Not enough data to calculate improvement yet.';

    if (todayAvg != null && yesterdayAvg != null && yesterdayAvg > 0) {
      const diff = todayAvg - yesterdayAvg;
      improvementPercentage = Math.round(((diff / yesterdayAvg) * 100) * 10) / 10;
      comparisonBasis = 'today_vs_yesterday';
      sufficientData = true;
    } else if (thisWeekAvg != null && prevWeekAvg != null && prevWeekAvg > 0) {
      const diff = thisWeekAvg - prevWeekAvg;
      improvementPercentage = Math.round(((diff / prevWeekAvg) * 100) * 10) / 10;
      comparisonBasis = 'this_week_vs_previous_week';
      sufficientData = true;
    }

    if (sufficientData && improvementPercentage != null) {
      if (improvementPercentage > 0) {
        message = `+${improvementPercentage}% improvement compared to ${comparisonBasis === 'today_vs_yesterday' ? 'yesterday' : 'last week'}.`;
      } else if (improvementPercentage < 0) {
        message = `${improvementPercentage}% change compared to ${comparisonBasis === 'today_vs_yesterday' ? 'yesterday' : 'last week'}. Keep practicing!`;
      } else {
        message = 'Consistent, stable performance maintained.';
      }
    }

    return {
      success: true,
      timezone: tz,
      today: { score: todayAvg, sessionCount: todayScores.length },
      yesterday: { score: yesterdayAvg, sessionCount: yesterdayScores.length },
      weeklyAverage: { score: thisWeekAvg, sessionCount: thisWeekScores.length },
      previousWeekAverage: { score: prevWeekAvg, sessionCount: prevWeekScores.length },
      monthlyAverage: { score: monthAvg, sessionCount: monthScores.length },
      improvementPercentage,
      comparisonBasis,
      sufficientData,
      message
    };
  }

  /**
   * GET /api/progress/report (Daily learning summary)
   */
  async getDailyReport(userId, options = {}) {
    const tz = normalizeTimezone(options.timezone);
    const now = new Date();
    const targetDateStr = options.date ? String(options.date).slice(0, 10) : formatDateInTimezone(now, tz);

    const userObjectId = new mongoose.Types.ObjectId(userId);
    const { startUtc, endUtc } = getUtcRangeForDateString(targetDateStr, tz);

    const sessions = await this.Session.aggregate([
      {
        $match: {
          userId: userObjectId,
          startTime: { $gte: startUtc, $lte: endUtc }
        }
      },
      {
        $project: {
          dateStr: { $dateToString: { date: '$startTime', timezone: tz, format: '%Y-%m-%d' } },
          startTime: 1,
          durationSeconds: { $ifNull: ['$durationSeconds', { $multiply: ['$minutes', 60] }] },
          completed: 1,
          grammarScore: 1,
          vocabularyScore: 1,
          fluencyScore: 1,
          communicationScore: 1,
          overallScore: 1,
          mistakes: 1,
          vocabularyLearned: 1,
          feedback: 1
        }
      },
      {
        $match: {
          dateStr: targetDateStr
        }
      }
    ]);

    const totalSpeakingSeconds = sessions.reduce((acc, s) => acc + (s.durationSeconds || 0), 0);
    const totalSessions = sessions.length;
    const completedList = sessions.filter(s => s.completed && s.overallScore != null);

    const avg = arr => arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10 : null;

    const avgGrammar = avg(completedList.map(s => s.grammarScore).filter(v => v != null));
    const avgVocab = avg(completedList.map(s => s.vocabularyScore).filter(v => v != null));
    const avgFluency = avg(completedList.map(s => s.fluencyScore).filter(v => v != null));
    const avgComm = avg(completedList.map(s => s.communicationScore).filter(v => v != null));
    const avgOverall = avg(completedList.map(s => s.overallScore).filter(v => v != null));

    // Aggregate real mistakes from practice
    const mistakeMap = new Map();
    for (const s of completedList) {
      if (Array.isArray(s.mistakes)) {
        for (const m of s.mistakes) {
          const key = typeof m === 'string' ? m : `${m.original} -> ${m.correction}`;
          if (!mistakeMap.has(key)) {
            mistakeMap.set(key, {
              original: m.original || (typeof m === 'string' ? m : ''),
              correction: m.correction || '',
              explanation: m.explanation || '',
              count: 1
            });
          } else {
            mistakeMap.get(key).count++;
          }
        }
      }
    }
    const mostCommonGrammarMistakes = [...mistakeMap.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 6);

    // Aggregate real vocabulary learned
    const vocabMap = new Map();
    for (const s of completedList) {
      if (Array.isArray(s.vocabularyLearned)) {
        for (const v of s.vocabularyLearned) {
          const w = typeof v === 'string' ? v : v.word;
          if (w && !vocabMap.has(w.toLowerCase())) {
            vocabMap.set(w.toLowerCase(), typeof v === 'string' ? { word: v } : v);
          }
        }
      }
    }
    const newVocabularyLearned = [...vocabMap.values()].slice(0, 8);

    // Qualitative overall performance rating
    let performanceRating = 'No sessions completed';
    if (avgOverall != null) {
      if (avgOverall >= 85) performanceRating = 'Excellent';
      else if (avgOverall >= 70) performanceRating = 'Proficient';
      else if (avgOverall >= 55) performanceRating = 'Intermediate';
      else performanceRating = 'Developing';
    }

    // Areas needing improvement
    const areasNeedingImprovement = [];
    if (completedList.length > 0) {
      if (avgGrammar != null && avgGrammar < 75) {
        areasNeedingImprovement.push('Grammatical accuracy: practice verb tenses and subject-verb agreements.');
      }
      if (avgVocab != null && avgVocab < 75) {
        areasNeedingImprovement.push('Vocabulary variety: incorporate more varied adjectives and descriptive terminology.');
      }
      if (avgFluency != null && avgFluency < 75) {
        areasNeedingImprovement.push('Conversational fluency: focus on smoother pacing and connecting related sentences.');
      }
      if (avgComm != null && avgComm < 75) {
        areasNeedingImprovement.push('Communication depth: give richer explanations and specific personal examples.');
      }
      if (areasNeedingImprovement.length === 0) {
        areasNeedingImprovement.push('Maintain high performance by tackling more complex and abstract conversation topics.');
      }
    }

    // Recommended topic for tomorrow based on lowest score
    let recommendedPracticeTopic = 'Daily conversational reflection';
    if (completedList.length > 0) {
      const scores = [
        { name: 'grammar', score: avgGrammar ?? 100 },
        { name: 'vocab', score: avgVocab ?? 100 },
        { name: 'fluency', score: avgFluency ?? 100 },
        { name: 'comm', score: avgComm ?? 100 }
      ].sort((a, b) => a.score - b.score);

      const lowest = scores[0].name;
      if (lowest === 'grammar') {
        recommendedPracticeTopic = 'Narrating Past Experiences and Key Decisions (Focus on Tenses)';
      } else if (lowest === 'vocab') {
        recommendedPracticeTopic = 'Professional & Creative Expression: Expanding Your Lexicon';
      } else if (lowest === 'fluency') {
        recommendedPracticeTopic = 'Unbroken Thought Flow: Connecting Clauses with Transitions';
      } else {
        recommendedPracticeTopic = 'Elaborating Complex Ideas and Persuasive Arguments';
      }
    }

    const minutes = Math.floor(totalSpeakingSeconds / 60);
    const seconds = totalSpeakingSeconds % 60;
    const totalSpeakingTimeStr = `${minutes}m ${seconds}s`;

    return {
      success: true,
      reportDate: targetDateStr,
      timezone: tz,
      totalSpeakingTime: totalSpeakingTimeStr,
      totalSpeakingSeconds,
      totalSessions,
      completedSessions: completedList.length,
      averageGrammarScore: avgGrammar,
      averageVocabularyScore: avgVocab,
      averageFluencyScore: avgFluency,
      averageCommunicationScore: avgComm,
      overallPerformanceScore: avgOverall,
      performanceRating,
      mostCommonGrammarMistakes,
      newVocabularyLearned,
      areasNeedingImprovement,
      recommendedPracticeTopic
    };
  }
}

module.exports = AnalyticsService;
