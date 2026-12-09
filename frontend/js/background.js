/* global chrome*/
/* global psl*/
// global variables, accessed in plugin_ui.js via chrome.extension.getBackgroundPage()
import psl from './psl-wrapper.js';
import { track, ensureDailyActive, setupTelemetry, trackInstalled, setTelemetryEnabled, ENABLED_KEY } from './telemetry.js';
let isWhiteList = {};
let isBlocked = {};
let results = {};
let isPhish = {};
let legitimatePercents = {};


// File level variables
let blackListing = [];
const whiteListing = [];
let inputBlockLenient = false;

const REDIRECT_PORT_NAME = 'REDIRECT_PORT_NAME';
const CLOSE_TAB_PORT_NAME = 'CLOSE_TAB_PORT_NAME';
const ML_PORT_NAME = 'ML_PORT_NAME';


const decisionTree = (root) => {
  const predictOne = (x) => {
    let node = root;
    while(node['type'] == 'split') {
      const threshold = node['threshold'].split(' <= ');
      if (x[threshold[0]] <= threshold[1]) { //Left
        node = node['left'];
      } else { //Right
        node = node['right'];
      }
    }
    return node['value'][0];
  };

  const predict = (X) => {
    return X.map((row) => predictOne(row));
  };

  return {
    'predict': predict,
    'predictOne': predictOne
  };
};


const randomForest = (clf) => {
  const predict = (X) => {
    let pred = [clf['estimators'].map((row) => decisionTree(row).predict(X))];
    pred = pred[0].map((col, i) => pred.map((row) => row[i]));
    const results = [];
    for (const p in pred) {
      let positive=0, negative=0;
      for (const i in pred[p]) {
        positive += pred[p][i][1];
        negative += pred[p][i][0];
      }
      results.push([positive>=negative, Math.max(positive, negative)]);
    }
    return results;
  };
  return {
    'predict': predict
  };
};


const fetchLive = (callback) => {
  fetch('https://api.chongluadao.vn/classifier.json')
    .then((data) => data.json())
    .then((data) => {
      chrome.storage.local.set({
        cache: data,
        cacheTime: Date.now()
      }, () => callback(data));
    });
};


const fetchCLF = (callback) => {
  chrome.storage.local.get(['cache', 'cacheTime'], (items) => {
    if (items.cache && items.cacheTime) {
      return callback(items.cache);
    }
    fetchLive(callback);
  });
};


const classify = (tabId, result, url)  => {
  /**
   * If this site is on whitelist, we don't need to classify it anymore
   * I return it here because don't know where to disable the ML event, should not trigger this
   * event later
   */
  if (isWhiteList[tabId] == url) {
    return;
  }

  let legitimateCount = 0;
  let suspiciousCount = 0;
  let phishingCount = 0;
  for (const key in result) {
    if (result[key] == '1') {
      phishingCount++;
    }
    else if (result[key] == '0') {
      suspiciousCount++;
    }
    else {
      legitimateCount++;
    }
  }
  legitimatePercents[tabId] = (
    legitimateCount / (phishingCount + suspiciousCount + legitimateCount) * 100);

  if (result.length) {
    const X = [result.map((row) => parseInt(row))];
    fetchCLF(function(clf) {
      const rf = randomForest(clf);
      isPhish[tabId] = rf.predict(X)[0][0];
      //TODO: correction
      if (isPhish[tabId] && legitimatePercents[tabId] > 60) {
        isPhish[tabId] = false;
      }
      updateBadge(isPhish[tabId], legitimatePercents[tabId], tabId);
    });
  }
};


const startup = () => {
  fetch('https://api.chongluadao.vn/v2/blacklist')
    .then((data) => data.json())
    .then((data) => {
      data.forEach((item) => {
        blackListing.push(item.url);
      });
    }).catch(() => {});


  fetch('https://api.chongluadao.vn/v2/whitelist')
    .then((data) => data.json())
    .then((data) => {
      data.forEach((item) => {
        whiteListing.push(item.url);
      });
    }).catch(() => {});
};

/**
 * Method to block user from accessing a phishing site
 * @param {String}   url of current site
 * @param {String}   blackSite URL of blacksite in our DB
 * @param {Integer}  tabId
 * @return Redirect
 */
const blockingFunction = (url, blackSite, tabId) => {
  const message = {
    site: url,
    match: blackSite,
    title: url,
    lenient: inputBlockLenient,
    favicon: `https://www.google.com/s2/favicons?domain=${url}`,
  };
  isBlocked[tabId] = url;

  chrome.action.setIcon({
    path: '../assets/cldvn_red.png',
    tabId
  });

  const redirectUrl = `${chrome.runtime.getURL('blocking.html')}#${JSON.stringify(message)}`;
  
  // Redirect the tab to the blocking page
  chrome.tabs.update(tabId, { url: redirectUrl }, () => {
    if (chrome.runtime.lastError) {
      console.error('Error redirecting tab:', chrome.runtime.lastError);
      return;
    }
    track('warning_shown', { verdict: 'dangerous', by: 'db' });
  });

  // We no longer return a redirectUrl object, as we're handling the redirect directly
};

const createUrlObject = (url) => {
  try {
    return new URL(url.replace('*.', ''));
  } catch(err) {
    return;
  }
};

/**
 * Method to decide if user can access an URL
 * @param {Object} details of onBeforeRequest event
 * @docs https://developer.chrome.com/docs/extensions/reference/webRequest/#event-onBeforeRequest
 */
const safeCheck = async ({ url, tabId, initiator }) => {
  // Invalid url
  if (!url || url.indexOf('chrome://') === 0 || url.indexOf(chrome.runtime.getURL('/')) === 0) {
    return;
  }
  
  // Blacklist is empty or undefined
  if (!blackListing || !blackListing.length) {
    return;
  }

  // In case user decided to not blocking this site, we let them in
  const whiteList = await getStorageData('whiteList');
  if (whiteList) {
    await setStorageData('whiteList', null);
    return;
  }

  const sites = blackListing;
  const currentUrl = createUrlObject(url);
  const currentSite = psl.parse(currentUrl.host);
  const currentPath = currentUrl.href.replaceAll('/', '');

  for (let i = 0; i < sites.length; ++i) {    
    const blackSite = createUrlObject(sites[i]);    
    if (!blackSite) {
      continue;
    }
    const prefix = sites[i].indexOf('*.');
    const suffix = blackSite.pathname;
    
    /**
     * Here we check if this blackSite is being blocked for all subdomains
     * format: *.blacksite.com
     */
    if (prefix) {          
      if(blackSite.host === currentSite.domain) {
        return blockingFunction(url, blackSite.host, tabId);
      }
    }

    /**
     * Now we check if this blacksite is being blocked for all url suffix
     * format: blacksite.com/*
     */
    if (suffix == '/*' && currentUrl.host === blackSite.host) {
      return blockingFunction(url, blackSite.host, tabId);
    }

    /**
     * If it wasn't blocked by prefix & suffix above, then we finally check if it match the pathname
     * format: blacksite.com/this-is-path-name?query=some-stupid-query
     */
    if(currentPath && currentPath == blackSite.href.replaceAll('/', '')) {
      return blockingFunction(url, blackSite.host, tabId);
    }
  }

  /**
   * Check if this site is in whitelist
   * REMEMBER : Have to check whitelist AFTER blacklist
   */

  // If not blocklisted, then just check the domain of the initiator instead of sub frame url
  const domain = getDomain(initiator || url);
  if (whiteListing.find((row) => row.includes(domain))) {
    isWhiteList[tabId] = domain;
    return;
  }

  return;
};

const sendCurrentUrl = (tab = null) => {
  if (tab && tab.tabId) {
    return updateBadge(isPhish[tab.tabId], legitimatePercents[tab.tabId], tab.tabId);
  }
  chrome.tabs.query({active: true, currentWindow: true}, ([tab]) =>  {
    updateBadge(isPhish[tab.id], legitimatePercents[tab.id], tab.id);
  });
};


const updateBadge = (isPhishing, legitimatePercent, tabId) => {
  chrome.action.setTitle({title: `P:${isPhishing} per: ${legitimatePercent}`, tabId});
  if (isPhishing) {
    return chrome.action.setIcon({
      path: '../assets/cldvn_red.png',
      tabId
    });
  }
  chrome.action.setIcon({
    path: '../assets/cldvn128.png',
    tabId
  });
};

/**
 * function to get domain from url
 * @param  {String}     url
 * @return {String}     domain
 */
const getDomain = (url) => {
  const matches = url.match(/^https?:\/\/([^/?#]+)(?:[/?#]|$)/i);
  return matches && matches[1];
};


chrome.runtime.onStartup.addListener(startup);
chrome.runtime.onInstalled.addListener((details) => {
  trackInstalled(details);
  startup();
  chrome.notifications.create({
    type: 'basic',
    iconUrl: chrome.runtime.getURL('assets/logo.png'),
    title: 'Cài đặt thành công!',
    message: 'Khởi động lại trình duyệt của bạn để có thể bắt đầu sử dụng ChongLuaDao. Xin cảm ơn!'
  });
});

chrome.tabs.onActivated.addListener(sendCurrentUrl);
chrome.tabs.onActivated.addListener(() => ensureDailyActive());
setupTelemetry();

/**
 * The blocking page's two buttons talk over ports. Without this listener
 * nothing answered them, so neither "Đóng" nor "Tôi muốn xem" did anything.
 * Each port is bound to the tab the blocking page is in.
 */
chrome.runtime.onConnect.addListener((port) => {
  const tabId = port.sender && port.sender.tab && port.sender.tab.id;
  if (tabId === undefined) return;
  port.onMessage.addListener(async (msg) => {
    if (port.name === CLOSE_TAB_PORT_NAME && msg.close_tab) {
      track('warning_went_back', { verdict: 'dangerous' });
      chrome.tabs.remove(tabId, () => void chrome.runtime.lastError);
    } else if (port.name === REDIRECT_PORT_NAME && msg.redirect && /^https?:\/\//i.test(msg.redirect)) {
      track('warning_proceeded', { verdict: 'dangerous', remember: false });
      // safeCheck lets the next request through once when this is set.
      await setStorageData('whiteList', true);
      chrome.tabs.update(tabId, { url: msg.redirect }, () => void chrome.runtime.lastError);
    }
  });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete') {
    chrome.tabs.sendMessage(tabId, { type: 'TAB_UPDATED', tab })
      .catch((error) => console.log('Error sending message to tab:', error));
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const { type } = message;
  
  switch (type) {
    case REDIRECT_PORT_NAME:
      chrome.tabs.update(message.tabId, { url: message.redirect }, () => {
        if (chrome.runtime.lastError) {
          console.error('Error updating tab:', chrome.runtime.lastError);
          sendResponse({ error: 'Error updating tab' });
        } else {
          sendResponse({ success: true });
        }
      });
      return true; // Indicates that the response is sent asynchronously

    case CLOSE_TAB_PORT_NAME:
      if (message.close_tab) {
        chrome.tabs.remove(message.tabId, () => {
          if (chrome.runtime.lastError) {
            console.error('Error closing tab:', chrome.runtime.lastError);
            sendResponse({ error: 'Error closing tab' });
          } else {
            sendResponse({ success: true });
          }
        });
      } else {
        sendResponse({ success: false, reason: 'close_tab flag not set' });
      }
      return true; // Indicates that the response is sent asynchronously

    case ML_PORT_NAME:
      const senderId = sender.tab ? sender.tab.id : null;
      if (message.input_block_list !== undefined) {
        blackListing = message.input_block_list;
        inputBlockLenient = message.input_block_lenient;
      }
      results[senderId] = message.request;
      
      // Use sender.tab instead of chrome.tabs.get
      if (sender.tab && sender.tab.url) {
        classify(senderId, message.request, sender.tab.url);
        sendResponse({ success: true });
      } else {
        sendResponse({ error: 'Unable to get tab information' });
      }
      return true;

    case 'CLD_TRACK':
      // Only the popup sends this (it has no tab); content scripts do.
      if (!sender.tab && message.name === 'popup_open') track('popup_open', { trigger: 'user' });
      sendResponse({ success: true });
      return false;

    case 'CLD_TELEMETRY_GET':
      chrome.storage.local.get(ENABLED_KEY, (r) => sendResponse({ enabled: r[ENABLED_KEY] !== false }));
      return true;

    case 'CLD_TELEMETRY_SET':
      if (sender.tab) return false;
      setTelemetryEnabled(message.enabled === true).then(() => sendResponse({ success: true }));
      return true;

    case 'GET_TAB_DATA':
      const { tabId } = message;
      sendResponse({
        isWhiteList: isWhiteList[tabId],
        isBlocked: isBlocked[tabId],
        results: results[tabId],
        isPhish: isPhish[tabId],
        legitimatePercents: legitimatePercents[tabId]
      });
      return true; // Indicates that the response is sent asynchronously
    
    default:
      console.warn('Unknown message type:', type);
      sendResponse({ error: 'Unknown message type' });
  }
});

chrome.webRequest.onBeforeRequest.addListener(safeCheck, {
  urls: ['*://*/*'],
  types: ['main_frame', 'sub_frame']
});


// Export variables and functions that need to be accessed from other parts of your extension
export { isWhiteList, isBlocked, results, isPhish, legitimatePercents, classify, sendCurrentUrl, updateBadge };

// Replace localStorage with chrome.storage.local
const getStorageData = (key) => {
  return new Promise((resolve) => {
    chrome.storage.local.get(key, (result) => {
      resolve(result[key]);
    });
  });
};

const setStorageData = (key, value) => {
  return new Promise((resolve) => {
    chrome.storage.local.set({ [key]: value }, resolve);
  });
};

