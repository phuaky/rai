/* rai — pure site-blocker settings and rule construction (worker + popup). */
var RaiSiteBlocker = (function () {
  'use strict';
  var KEY = 'rai_site_blocker';
  var RULE_ID = 800001; // Reserved for site blocking; leave other dynamic rules alone.
  var MAX_DOMAINS = 500;
  var DEFAULT_SCHEDULE = {
    enabled: false,
    start: '23:00',
    end: '07:00',
    domains: ['x.com', 'youtube.com']
  };

  function normalizeDomain(input) {
    if (typeof input !== 'string' || !input.trim()) throw new Error('Enter a domain, such as reddit.com.');
    var value = input.trim();
    if (/\s|\\|\*/.test(value)) throw new Error('Enter one domain or website URL, without spaces or wildcards.');
    var url;
    try { url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value : 'https://' + value); }
    catch (_) { throw new Error('Enter a valid domain or website URL.'); }
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
      throw new Error('Use an http:// or https:// website URL without login details.');
    }
    var domain = url.hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
    var labels = domain.split('.');
    if (domain.length > 253 || (labels.length < 2 && domain !== 'localhost') ||
        labels.some(function (label) { return !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label); })) {
      throw new Error('Enter a domain, such as reddit.com, or an IPv4 address.');
    }
    return domain;
  }

  function parseTimeMinutes(value) {
    if (typeof value !== 'string') return -1;
    var m = value.trim().match(/^([01]\d|2[0-3]):([0-5]\d)$/);
    if (!m) return -1;
    return Number(m[1]) * 60 + Number(m[2]);
  }

  function normalizeTime(input, fallback) {
    if (input === undefined || input === null || input === '') return fallback;
    if (typeof input !== 'string' || parseTimeMinutes(input) < 0) {
      throw new Error('Enter a valid 24-hour time, such as 23:00.');
    }
    return input.trim();
  }

  function normalizeSchedule(raw) {
    if (raw === undefined || raw === null) {
      return {
        enabled: DEFAULT_SCHEDULE.enabled,
        start: DEFAULT_SCHEDULE.start,
        end: DEFAULT_SCHEDULE.end,
        domains: DEFAULT_SCHEDULE.domains.slice().sort()
      };
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('The saved curfew schedule is invalid.');
    }
    if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
      throw new Error('Choose whether the curfew schedule is on or off.');
    }
    var start = normalizeTime(raw.start, DEFAULT_SCHEDULE.start);
    var end = normalizeTime(raw.end, DEFAULT_SCHEDULE.end);
    var rawDomains = raw.domains === undefined ? DEFAULT_SCHEDULE.domains : raw.domains;
    if (!Array.isArray(rawDomains)) {
      throw new Error('The scheduled site list is invalid.');
    }
    var domains = Array.from(new Set(rawDomains.map(normalizeDomain))).sort();
    if (domains.length > MAX_DOMAINS) {
      throw new Error('The schedule can hold up to ' + MAX_DOMAINS + ' sites.');
    }
    return {
      enabled: raw.enabled === true,
      start: start,
      end: end,
      domains: domains
    };
  }

  function isScheduleActive(schedule, nowDate) {
    if (!schedule || typeof schedule !== 'object' || schedule.enabled !== true) return false;
    var startMins = parseTimeMinutes(schedule.start || DEFAULT_SCHEDULE.start);
    var endMins = parseTimeMinutes(schedule.end || DEFAULT_SCHEDULE.end);
    if (startMins < 0 || endMins < 0) return false;

    var d = (nowDate && typeof nowDate.getHours === 'function' && typeof nowDate.getMinutes === 'function')
      ? nowDate
      : (nowDate !== undefined && nowDate !== null ? new Date(nowDate) : new Date());
    if (!d || typeof d.getTime !== 'function' || Number.isNaN(d.getTime())) return false;

    var curMins = d.getHours() * 60 + d.getMinutes();
    if (startMins === endMins) return true;
    if (startMins < endMins) {
      return curMins >= startMins && curMins < endMins;
    }
    // Overnight wrap (e.g. 23:00 -> 07:00)
    return curMins >= startMins || curMins < endMins;
  }

  function state(value) {
    value = value || {};
    if (value.domains !== undefined && !Array.isArray(value.domains)) throw new Error('The saved blocklist is invalid.');
    var domains = Array.from(new Set((value.domains || []).map(normalizeDomain))).sort();
    if (domains.length > MAX_DOMAINS) throw new Error('The blocklist can hold up to ' + MAX_DOMAINS + ' sites.');
    var schedule = normalizeSchedule(value.schedule);
    return { enabled: value.enabled !== false, domains: domains, schedule: schedule };
  }

  function effectiveDomains(value, nowDate) {
    var config = state(value);
    if (!config.enabled) return [];
    var combined = config.domains.slice();
    if (isScheduleActive(config.schedule, nowDate) && config.schedule.domains.length) {
      combined = combined.concat(config.schedule.domains);
    }
    return Array.from(new Set(combined)).sort();
  }

  function rules(value, nowDate) {
    var domains = effectiveDomains(value, nowDate);
    if (!domains.length) return [];
    return [{
      id: RULE_ID,
      priority: 1,
      action: { type: 'block' },
      condition: { requestDomains: domains, resourceTypes: ['main_frame'] }
    }];
  }

  function matchingDomain(hostname, domainsOrConfig, nowDate) {
    if (typeof hostname !== 'string' || !hostname) return null;
    var host = hostname.toLowerCase().replace(/\.$/, '');
    var domains;
    if (Array.isArray(domainsOrConfig)) {
      domains = domainsOrConfig;
    } else if (domainsOrConfig && typeof domainsOrConfig === 'object') {
      domains = effectiveDomains(domainsOrConfig, nowDate);
    } else {
      return null;
    }
    return domains.find(function (domain) { return host === domain || host.endsWith('.' + domain); }) || null;
  }

  return {
    KEY: KEY,
    RULE_ID: RULE_ID,
    MAX_DOMAINS: MAX_DOMAINS,
    DEFAULT_SCHEDULE: DEFAULT_SCHEDULE,
    normalizeDomain: normalizeDomain,
    isScheduleActive: isScheduleActive,
    effectiveDomains: effectiveDomains,
    state: state,
    rules: rules,
    matchingDomain: matchingDomain
  };
})();
