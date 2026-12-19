'use strict';
const express = require('express');

/**
 * Creates the progress analytics router.
 * @param {import('../services/analytics')} analyticsService
 * @param {Function} authMiddleware
 * @param {Function} requireDbMiddleware
 */
function createProgressRouter(analyticsService, authMiddleware, requireDbMiddleware) {
  const router = express.Router();

  // All endpoints require user authentication and connected database
  router.use(authMiddleware);
  router.use(requireDbMiddleware);

  /**
   * Helper to extract timezone from query or headers
   */
  function extractTimezone(req) {
    return req.query.timezone || req.headers['x-timezone'] || 'UTC';
  }

  // GET /api/progress/daily
  router.get('/daily', async (req, res) => {
    try {
      const timezone = extractTimezone(req);
      const { range, startDate, endDate } = req.query;
      const data = await analyticsService.getDailyProgress(req.userId, {
        timezone,
        range,
        startDate,
        endDate
      });
      res.json(data);
    } catch (err) {
      console.error('Error in GET /api/progress/daily:', err);
      res.status(500).json({ success: false, message: 'Could not calculate daily progress.' });
    }
  });

  // GET /api/progress/weekly
  router.get('/weekly', async (req, res) => {
    try {
      const timezone = extractTimezone(req);
      const data = await analyticsService.getWeeklyProgress(req.userId, { timezone });
      res.json(data);
    } catch (err) {
      console.error('Error in GET /api/progress/weekly:', err);
      res.status(500).json({ success: false, message: 'Could not calculate weekly progress.' });
    }
  });

  // GET /api/progress/monthly
  router.get('/monthly', async (req, res) => {
    try {
      const timezone = extractTimezone(req);
      const data = await analyticsService.getMonthlyProgress(req.userId, { timezone });
      res.json(data);
    } catch (err) {
      console.error('Error in GET /api/progress/monthly:', err);
      res.status(500).json({ success: false, message: 'Could not calculate monthly progress.' });
    }
  });

  // GET /api/progress/activity
  router.get('/activity', async (req, res) => {
    try {
      const timezone = extractTimezone(req);
      const data = await analyticsService.getActivity(req.userId, { timezone });
      res.json(data);
    } catch (err) {
      console.error('Error in GET /api/progress/activity:', err);
      res.status(500).json({ success: false, message: 'Could not calculate activity history.' });
    }
  });

  // GET /api/progress/streak
  router.get('/streak', async (req, res) => {
    try {
      const timezone = extractTimezone(req);
      const data = await analyticsService.getStreak(req.userId, { timezone });
      res.json(data);
    } catch (err) {
      console.error('Error in GET /api/progress/streak:', err);
      res.status(500).json({ success: false, message: 'Could not calculate streak.' });
    }
  });

  // GET /api/progress/comparison
  router.get('/comparison', async (req, res) => {
    try {
      const timezone = extractTimezone(req);
      const data = await analyticsService.getComparison(req.userId, { timezone });
      res.json(data);
    } catch (err) {
      console.error('Error in GET /api/progress/comparison:', err);
      res.status(500).json({ success: false, message: 'Could not calculate performance comparison.' });
    }
  });

  // GET /api/progress/report
  router.get('/report', async (req, res) => {
    try {
      const timezone = extractTimezone(req);
      const { date } = req.query;
      const data = await analyticsService.getDailyReport(req.userId, { timezone, date });
      res.json(data);
    } catch (err) {
      console.error('Error in GET /api/progress/report:', err);
      res.status(500).json({ success: false, message: 'Could not generate learning report.' });
    }
  });

  return router;
}

module.exports = createProgressRouter;
