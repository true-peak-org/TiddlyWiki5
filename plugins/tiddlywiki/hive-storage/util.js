/*\
title: $:/plugins/tiddlywiki/hive-storage/util.js
type: application/javascript
module-type: library

Utility methods for the IndexedDB based Hive storage plugin

\*/

"use strict";

function HiveStorageUtil(wiki,options) {
	this.options = options || {};
	this.wiki = wiki;
	this.cachedTiddlers = [];
	this.QUOTA_EXCEEDED_ALERT_TITLE = "$:/config/HiveStorage/QuotaExceededAlert";
	this.DEFAULT_QUOTA_EXCEEDED_ALERT_PREFIX = "Quota exceeded attempting to store `";
	this.DEFAULT_QUOTA_EXCEEDED_ALERT_SUFFIX = "` in browser indexed database";
	// The standalone wiki and each published wiki keep their working copies
	// in separate databases, so that the edits and settings of one wiki do
	// not leak into another one that is served from the same origin
	this.databaseName = options.databaseName || "tiddlywiki";
	this.storeName = "tiddlers";
}

/*
Return the root post of the wiki from the address of the app: an explicit
?root=@author/permlink query, or a rooted path such as /@author/permlink
or /hive/@author/permlink. The shell of the app may also set
$tw.boot.hiveRoot before the boot.
*/
function getRoot(location) {
	var root = $tw.boot && $tw.boot.hiveRoot;
	if(root && root.author && root.permlink) {
		return root;
	}
	location = location || (typeof window !== "undefined" ? window.location : null);
	if(!location) {
		return null;
	}
	var query = null;
	var queryMatch = /[?&]root=([^&]*)/.exec(String(location.search || ""));
	if(queryMatch) {
		try {
			query = decodeURIComponent(queryMatch[1].replace(/\+/g," "));
		} catch(err) {
			query = queryMatch[1];
		}
	}
	if(query) {
		var parsed = /^@?([^/]+)\/([^/?#]+)$/.exec(String(query).trim());
		if(parsed) {
			return {author: parsed[1],permlink: parsed[2]};
		}
	}
	var path = String(location.pathname || "").replace(/\/+$/,""),
		pattern = /\/@([^/@]+)\/([^/?#@]+)/g,
		match,
		root = null;
	// The last @author/permlink pair names the wiki. An earlier pair can name
	// the application that the wiki is opened in.
	while((match = pattern.exec(path))) { root = match; }
	if(root) {
		return {author: root[1],permlink: root[2]};
	}
	return null;
}

/*
Return the name of the indexed database that holds the working copies of a
wiki. The same name is derived by the raw markup that restores the settings
before the boot.
*/
function getDatabaseName(root) {
	return root ? "tiddlywiki:hive:@" + root.author + "/" + root.permlink : "tiddlywiki";
}

/*
The settings of a reader are system tiddlers. In the rooted mode the content
comes from the chain, so only the system tiddlers are restored from the
indexed database. A few system tiddlers are derived from the chain or are
managed by the reader view and must not be restored.
*/
// Set when a wiki has been started in this browser but its root post has not
// been published. Keep in sync with LOCAL_WIKI_TITLE in hiveutil.js and with
// the copy of this rule in rawmarkup.js.
var LOCAL_WIKI_TITLE = "$:/config/tiddlywiki/hive/local-wiki";

var NON_RESTORABLE_TITLES = {
		"$:/StoryList": true,
		"$:/DefaultTiddlers": true,
		"$:/state/sidebar": true,
		"$:/config/tiddlywiki/hive/remote": true,
		"$:/config/tiddlywiki/hive/permalink": true,
		"$:/config/tiddlywiki/hive/wiki-id": true
	},
	NON_RESTORABLE_PREFIXES = ["$:/hive/","$:/temp/","$:/state/popup/"];

function isRestorableTitle(title,rooted,localOnly) {
	if(!rooted) {
		return true;
	}
	if(title.indexOf("$:/") !== 0) {
	// A wiki that is only on this device keeps its content in the indexed
	// database; a published wiki takes its content from the chain
		return localOnly === true;
	}
	if(NON_RESTORABLE_TITLES[title]) {
		return false;
	}
	for(var t=0; t<NON_RESTORABLE_PREFIXES.length; t++) {
		if(title.indexOf(NON_RESTORABLE_PREFIXES[t]) === 0) {
			return false;
		}
	}
	return true;
}

/*
Return whether the plugin is enabled
*/
HiveStorageUtil.prototype.isEnabled = function() {
	return $tw.wiki.getTiddlerText(this.options.enabledTitle) === "yes";
};

/*
Return the tiddlers that have been marked for preloading
*/
HiveStorageUtil.prototype.cachePreloadTiddlers = function() {
	var self = this;
	$tw.utils.each($tw.boot.preloadDirty, function(item) {
		var tiddler = self.wiki.getTiddler(item);
		self.cachedTiddlers.push(tiddler);
	});
};

/*
Add the cached tiddlers to the wiki
*/
HiveStorageUtil.prototype.addCachedTiddlers = function() {
	var self = this;
	if(this.cachedTiddlers.length > 0) {
		$tw.utils.each(this.cachedTiddlers,function(tiddler) {
			self.wiki.addTiddler(tiddler);
		});
		this.cachedTiddlers.length = 0;
	}
};

/*
Open the database that holds the tiddlers
*/
HiveStorageUtil.prototype.openDatabase = function(callback) {
	var self = this;
	if(this.db) {
		return callback(null,this.db);
	}
	if(!window.indexedDB) {
		return callback("Indexed database is not available in this browser");
	}
	var request = window.indexedDB.open(this.databaseName,1);
	request.onupgradeneeded = function(event) {
		var db = event.target.result;
		if(!db.objectStoreNames.contains(self.storeName)) {
			db.createObjectStore(self.storeName);
		}
	};
	request.onsuccess = function(event) {
		self.db = event.target.result;
		callback(null,self.db);
	};
	request.onerror = function(event) {
		callback(event.target.error);
	};
};

/*
Save the tiddler under the given title, or mark it as deleted when there is
no tiddler to save
*/
HiveStorageUtil.prototype.saveTiddlerToIndexedDB = function(title,callback) {
	var self = this;
	this.openDatabase(function(err,db) {
		if(err) {
			return callback(err);
		}
		var tiddler = self.wiki.getTiddler(title);
		var tx = db.transaction(self.storeName,"readwrite");
		var store = tx.objectStore(self.storeName);
		if(tiddler) {
			if(self.wiki.tiddlerExists(title)) {
				store.put(JSON.stringify(tiddler.getFieldStrings()),title);
			} else {
				store.delete(title);
			}
		} else {
			// In the database use the special value of an empty string to mark the
			// tiddler as deleted. On future page loads, if the tiddler is already
			// missing from the wiki then the blank entry will be removed from the
			// database. Otherwise, the tiddler will be deleted.
			store.put("",title);
		}
		tx.oncomplete = function() {
			callback(null);
		};
		tx.onerror = function() {
			callback(tx.error);
		};
	});
};

/*
Remove the tiddler under the given title from the indexed database
*/
HiveStorageUtil.prototype.removeTiddlerFromIndexedDB = function(title) {
	var self = this;
	this.openDatabase(function(err,db) {
		if(err) {
			return;
		}
		var tx = db.transaction(self.storeName,"readwrite");
		tx.objectStore(self.storeName).delete(title);
		tx.oncomplete = function() {
			if(self.options.logger) {
				self.options.logger.log("Hive storage: removed " + title);
			}
		};
		tx.onerror = function() {
			if(self.options.logger) {
				self.options.logger.log("Hive storage: error removing " + title);
			}
		};
	});
};

/*
Return all the tiddlers that are stored in the indexed database
*/
HiveStorageUtil.prototype.getAllTiddlersFromIndexedDB = function(callback) {
	var self = this;
	this.openDatabase(function(err,db) {
		if(err) {
			return callback(err);
		}
		var entries = [],
			tx = db.transaction(self.storeName,"readonly"),
			store = tx.objectStore(self.storeName),
			request = store.openCursor();
		request.onsuccess = function(event) {
			var cursor = event.target.result;
			if(cursor) {
				entries.push({title: cursor.key,value: cursor.value});
				cursor.continue();
			} else {
				callback(null,entries);
			}
		};
		request.onerror = function(event) {
			callback(event.target.error);
		};
	});
};

/*
Clear the indexed database
*/
HiveStorageUtil.prototype.clearIndexedDB = function(callback) {
	var self = this;
	this.openDatabase(function(err,db) {
		if(err) {
			return callback(err);
		}
		var tx = db.transaction(self.storeName,"readwrite");
		tx.objectStore(self.storeName).clear();
		tx.oncomplete = function() {
			callback(null);
		};
		tx.onerror = function() {
			callback(tx.error);
		};
	});
};

exports.HiveStorageUtil = HiveStorageUtil;
exports.LOCAL_WIKI_TITLE = LOCAL_WIKI_TITLE;
exports.getRoot = getRoot;
exports.getDatabaseName = getDatabaseName;
exports.isRestorableTitle = isRestorableTitle;
