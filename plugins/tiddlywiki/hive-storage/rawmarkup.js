/*\
title: $:/plugins/tiddlywiki/hive-storage/rawmarkup.js
type: application/javascript
module-type: library

Startup code injected as raw markup

\*/

// Need to initialise these because we run before bootprefix.js and boot.js
$tw = window.$tw || Object.create(null);
$tw.hooks = $tw.hooks || { names: {}};
$tw.boot = $tw.boot || {};
$tw.boot.preloadDirty = $tw.boot.preloadDirty || [];
// Hook the point in the startup process when the tiddlers have been loaded but plugins not unpacked
var hookName = "th-boot-tiddlers-loaded";
if(Object.prototype.hasOwnProperty.call($tw.hooks.names,hookName)) {
	$tw.hooks.names[hookName].push(hookBootTiddlersLoaded);
} else {
	$tw.hooks.names[hookName] = [hookBootTiddlersLoaded];
}

var DEFAULT_STORY_VIEW_TITLE = "$:/config/HiveStorage/DefaultStoryView",
	// Keep in sync with LOCAL_WIKI_TITLE in util.js and hiveutil.js
	LOCAL_WIKI_TITLE = "$:/config/tiddlywiki/hive/local-wiki",
	NON_RESTORABLE_TITLES = {
		"$:/StoryList": true,
		"$:/DefaultTiddlers": true,
		"$:/state/sidebar": true,
		"$:/config/tiddlywiki/hive/remote": true,
		"$:/config/tiddlywiki/hive/permalink": true,
		"$:/config/tiddlywiki/hive/wiki-id": true
	},
	NON_RESTORABLE_PREFIXES = ["$:/hive/","$:/temp/","$:/state/popup/"];

/*
Return the root post of the wiki from the address of the app: an explicit
?root=@author/permlink query, or a rooted path such as /@author/permlink
or /hive/@author/permlink. The shell of the app may also set
$tw.boot.hiveRoot before the boot.

Keep this in sync with getRoot() in util.js: the raw markup runs before the
plugin modules are available.
*/
function getRoot() {
	var root = $tw.boot.hiveRoot;
	if(root && root.author && root.permlink) {
		return root;
	}
	var query = null;
	var queryMatch = /[?&]root=([^&]*)/.exec(String(window.location.search || ""));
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
	var path = String((window.location && window.location.pathname) || "").replace(/\/+$/,""),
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
The standalone wiki and each published wiki keep their working copies in
separate databases, so that the edits and settings of one wiki do not leak
into another one served from the same origin.

Keep this in sync with getDatabaseName() in util.js.
*/
function getDatabaseName(root) {
	return root ? "tiddlywiki:hive:@" + root.author + "/" + root.permlink : "tiddlywiki";
}

/*
In the rooted mode the content comes from the chain, so only the system
tiddlers are restored from the indexed database. A few system tiddlers are
derived from the chain or managed by the reader view and must not be
restored.

Keep this in sync with isRestorableTitle() in util.js.
*/
function isRestorableTitle(title,rooted,localOnly) {
	if(!rooted) {
		return true;
	}
	if(title.indexOf("$:/") !== 0) {
	// Only a wiki that is still local keeps its content in the database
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
A reader that has not chosen a story view yet gets the default of the shell.
The default is a system tiddler, so it is never published with the wiki.
*/
function applyDefaultStoryView() {
	if($tw.wiki.tiddlerExists("$:/view")) {
		return;
	}
	// getTiddlerText is a wikimethod module that has not been loaded when
	// this hook runs, so read the field from the tiddler directly.
	var setting = $tw.wiki.getTiddler(DEFAULT_STORY_VIEW_TITLE),
		view = setting ? String(setting.fields.text || "").trim() : "";
	if(view) {
		$tw.wiki.addTiddler({title: "$:/view",text: view});
	}
}

/*
Bootstrap a minimal hive storage instance so that the hook can read the
indexed database before the hive-storage startup module has created the
full instance that is used for saving
*/
function bootstrapHiveStorage() {
	if($tw.hiveStorage) {
		return;
	}
	$tw.hiveStorage = {
		databaseName: getDatabaseName(getRoot()),
		storeName: "tiddlers",
		openDatabase: function(callback) {
			if(this.db) {
				return callback(null,this.db);
			}
			var self = this;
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
		},
		getAllTiddlersFromIndexedDB: function(callback) {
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
		},
		saveTiddlerToIndexedDB: function(title,callback) {
			callback = callback || function() {};
			var self = this;
			this.openDatabase(function(err,db) {
				if(err) {
					return callback(err);
				}
				var tiddler = $tw.wiki.getTiddler(title),
					tx = db.transaction(self.storeName,"readwrite"),
					store = tx.objectStore(self.storeName);
				if(tiddler && $tw.wiki.tiddlerExists(title)) {
					store.put(JSON.stringify(tiddler.getFieldStrings()),title);
				} else {
					// A blank entry is a deletion marker
					store.put("",title);
				}
				tx.oncomplete = function() {
					callback(null);
				};
				tx.onerror = function() {
					callback(tx.error);
				};
			});
		},
		removeTiddlerFromIndexedDB: function(title) {
			var self = this;
			this.openDatabase(function(err,db) {
				if(err) {
					return;
				}
				var tx = db.transaction(self.storeName,"readwrite");
				tx.objectStore(self.storeName).delete(title);
			});
		}
	};
}

// Load tiddlers from the indexed database
function hookBootTiddlersLoaded() {
	bootstrapHiveStorage();
	var rooted = !!getRoot(),
		log = [];
	$tw.hiveStorage.getAllTiddlersFromIndexedDB(function(err,entries) {
		if(err) {
			applyDefaultStoryView();
			return;
		}
		// A marker for a wiki that has not been published yet means that the
		// content in this database is the work of the reader, not a copy of
		// the chain. It is restored before the Hive startup module reads the
		// root post, so the wiki can be continued when the post is still
		// missing.
		var localOnly = false;
		entries.forEach(function(entry) {
			if(entry.title !== LOCAL_WIKI_TITLE || !entry.value) {
				return;
			}
			try {
				var marker = JSON.parse(entry.value);
				localOnly = Boolean(marker && marker.text === "yes");
			} catch(err) {}
		});
		entries.forEach(function(entry) {
			if(!isRestorableTitle(entry.title,rooted,localOnly)) {
				return;
			}
			var jsonData = entry.value;
			if(jsonData) {
				var json;
				try {
					json = JSON.parse(jsonData);
				} catch(e) {
					json = null;
				}
				if(json) {
					var incomingTiddler = new $tw.Tiddler(json);
					if(incomingTiddler) {
						var title = incomingTiddler.fields.title,
							existingTiddler = $tw.wiki.getTiddler(title);
						if(existingTiddler && existingTiddler.isEqual(incomingTiddler)) {
							// If the incoming tiddler is the same as the existing then we do nothing
						} else {
							$tw.wiki.addTiddler(incomingTiddler);
							log.push(title);
						}
					}
				}
			} else {
				// A blank entry marks the tiddler in the given title as deleted
				var title = entry.title;
				if($tw.wiki.tiddlerExists(title)) {
					// The deletion has not taken effect yet, so enforce it here
					$tw.wiki.deleteTiddler(title);
				} else {
					// The deletion has already been applied, so the marker has
					// served its purpose and is removed
					$tw.hiveStorage.removeTiddlerFromIndexedDB(title);
				}
			}
		});
		applyDefaultStoryView();
		// Make sure that all the tiddlers we've loaded are marked as dirty at startup
		Array.prototype.push.apply($tw.boot.preloadDirty,log);
		// Save the log
		$tw.wiki.addTiddler({
			title: "$:/temp/HiveStorage/Log",
			text: $tw.utils.stringifyList(log)
		});
	});
}
