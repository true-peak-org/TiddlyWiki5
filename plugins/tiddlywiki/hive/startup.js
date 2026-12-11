/*\
title: $:/plugins/tiddlywiki/hive/startup
type: application/javascript
module-type: startup

Load the wiki from the Hive chain when the wiki file is served in a
rooted mode such as /@author/permlink, or when the root post is named
with the ?root=@author/permlink query. The app reads its own address, so
that it does not depend on the host that serves it.

\*/

"use strict";

exports.name = "hive-root";
exports.platforms = ["browser"];
exports.after = ["startup"];
exports.synchronous = true;

/*
Return the root post of the wiki from the address of the app: an explicit
?root=@author/permlink query, or a rooted path such as /@author/permlink
or /hive/@author/permlink. The shell of the app may also set
$tw.boot.hiveRoot before the boot.
*/
function getRoot() {
	if($tw.boot.hiveRoot) {
		return $tw.boot.hiveRoot;
	}
	var query = null;
	try {
		query = new URLSearchParams(window.location.search).get("root");
	} catch(err) {
		query = null;
	}
	if(query) {
		var parsed = /^@?([^/]+)\/([^/?#]+)$/.exec(String(query).trim());
		if(parsed) {
			return {author: parsed[1],permlink: parsed[2]};
		}
	}
	var path = String((window.location && window.location.pathname) || "").replace(/\/+$/,""),
		match = /\/@([^/]+)\/([^/?#]+)$/.exec(path);
	if(match) {
		return {author: match[1],permlink: match[2]};
	}
	return null;
}

exports.startup = function() {
	var root = getRoot();
	if(!root) {
		return;
	}
	var HiveStore = require("$:/plugins/tiddlywiki/hive/hivestore.js").HiveStore,
		HiveApi = require("$:/plugins/tiddlywiki/hive/hiveapi.js").HiveApi,
		store = new HiveStore({wiki: $tw.wiki}),
		config = store.getConfig();
	store.api = new HiveApi({rpc: config.rpc});
	// The rooted view is a reader view of the published wiki, the sidebar
	// of the standalone shell is not part of it. Set before the load, so
	// that the sidebar does not flash while the chain is read. The previous
	// state is restored when the address names a wiki that does not exist
	// yet: that wiki is edited, not read, so its sidebar has to stay
	var previousSidebar = $tw.wiki.getTiddler("$:/state/sidebar");
	$tw.wiki.addTiddler({title: "$:/state/sidebar",text: "no"});
	// Snapshot the non system tiddlers that the shell was packaged with,
	// so that after the load the defaults that the published wiki does
	// not contain can be removed
	var preloaded = [];
	$tw.wiki.allTitles().forEach(function(title) {
		if(title.charAt(0) === "$") {
			return;
		}
		var tiddler = $tw.wiki.getTiddler(title);
		if(tiddler) {
			preloaded.push({title: title,tiddler: tiddler});
		}
	});
	// The keychain is not needed for loading
	store.load("@" + root.author + "/" + root.permlink,{createIfMissing: true},function(err,result) {
		if(err) {
			store.setStatus("Error: " + err);
			$tw.utils.error("Hive: " + err);
			return;
		}
		if(result && result.created) {
			// The address names a root post that does not exist yet: a new
			// wiki is created there. Keep the tiddlers of the shell as the
			// starting content of that wiki, and tell the reader that the
			// wiki is new, so that a missing post is not mistaken for an
			// error
			if(previousSidebar) {
				$tw.wiki.addTiddler(previousSidebar);
			} else {
				$tw.wiki.deleteTiddler("$:/state/sidebar");
			}
			var message = "The Hive post @" + result.author + "/" + result.permlink +
				" does not exist yet. A new wiki will be created there: saving this wiki publishes its root post at that address.";
			store.setStatus(message);
			if(typeof window !== "undefined" && window.alert) {
				window.alert(message);
			}
			$tw.utils.log("Hive: " + message);
			return;
		}
		// Remove the packaged defaults that the chain load did not
		// overwrite, so that the rooted view shows the published wiki
		// instead of the demo tiddlers of the shell
		preloaded.forEach(function(entry) {
			var current = $tw.wiki.getTiddler(entry.title);
			if(current && current.isEqual(entry.tiddler)) {
				$tw.wiki.deleteTiddler(entry.title);
			}
		});
		// The doc tiddlers of the plugin cannot be deleted because they
		// live inside the plugin, but the story of the shell opens them.
		// Open the tiddler that the uri fragment of the rooted url
		// names - the core has opened it from the hash at startup, and
		// this callback would otherwise replace the story with the home
		// tiddler. Without a fragment, or when the tiddler of the
		// fragment was not published, the home tiddler is opened
		var target = null;
		if($tw.locationHash && $tw.locationHash.length > 1) {
			var hash = $tw.locationHash.substr(1),
				split = hash.indexOf(":");
			target = $tw.utils.decodeURIComponentSafe((split === -1 ? hash : hash.substr(0,split)).trim());
		}
		var open = target && $tw.wiki.getTiddler(target) ? [target] : ($tw.wiki.getTiddler("Home") ? ["Home"] : []);
		$tw.wiki.addTiddler({title: "$:/DefaultTiddlers",text: $tw.utils.stringifyList(open)});
		$tw.wiki.addTiddler({title: "$:/StoryList",list: open});
		// Pin the location of the wiki in the settings, so that a save
		// operates on this wiki and a load with an empty field reloads it
		$tw.wiki.addTiddler(new $tw.Tiddler({title: "$:/config/tiddlywiki/hive/permalink",text: "@" + root.author + "/" + root.permlink}));
		$tw.utils.log("Hive: " + store.getStatusText());
	});
};
