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
or /hive/@author/permlink. A path may continue with the title of a tiddler,
for example /hive/@author/permlink/My%20Tiddler. The shell of the app may
also set $tw.boot.hiveRoot before the boot.
*/
function decodeTitle(value) {
	try {
		return decodeURIComponent(value);
	} catch(err) {
		return value;
	}
}

/*
Parse the rooted address. An address can name an application and then the
wiki that it opens: /@app-author/app-permlink/@wiki-author/wiki-permlink.
The last @author/permlink pair is the wiki whose tiddlers are loaded; an
earlier pair only identifies the application that holds the reader.
*/
function parseRootedPath() {
	var path = String((window.location && window.location.pathname) || "").replace(/\/+$/,""),
		pattern = /\/@([^/@]+)\/([^/?#@]+)/g,
		match,
		root = null,
		rootCount = 0;
	while((match = pattern.exec(path))) {
		root = match;
		rootCount++;
	}
	if(!root) {
		return null;
	}
	return {
		author: root[1],
		permlink: root[2],
		tiddler: path.substring(root.index + root[0].length).replace(/^\/+/,""),
		// A second root in the path explicitly names a wiki to open, just
		// like the /wiki/ route does. A missing post there is a new wiki.
		wikiRoute: rootCount > 1 || /\/wiki\/@[^/]+\/[^/?#]+/.test(path)
	};
}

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
	var parsed = parseRootedPath();
	if(parsed) {
		return {
			author: parsed.author,
			permlink: parsed.permlink,
			tiddler: parsed.tiddler ? decodeTitle(parsed.tiddler).trim() : "",
			// Only the /wiki/ route asks for the wiki application. A rooted
			// address of an html application must stay that application.
			wikiRoute: parsed.wikiRoute
		};
	}
	return null;
}

/*
Return the tiddler that the address names: the path after the root post,
when the app is served in a rooted mode, or the uri fragment. The path is
preferred, so that the same address works before the wiki boots and when
the tiddler is an html application that the shim serves at the top level
*/
function getTarget(root) {
	var parsed = parseRootedPath();
	if(parsed && parsed.tiddler) {
		return decodeTitle(parsed.tiddler).trim();
	}
	if(root && root.tiddler) {
		return root.tiddler;
	}
	if($tw.locationHash && $tw.locationHash.length > 1) {
		var hash = $tw.locationHash.substr(1),
			split = hash.indexOf(":"),
			value = (split === -1 ? hash : hash.substr(0,split)).trim();
		return value ? $tw.utils.decodeURIComponentSafe(value) : "";
	}
	return "";
}

/*
Return the address of the root post of the wiki in the current address
bar. An html application that replaces the wiki document has to resolve
its relative assets against the root post, not against the path of the
tiddler that was asked for
*/
function getBaseHref() {
	var path = String((window.location && window.location.pathname) || "").replace(/\/+$/,""),
		match = /\/@[^/]+\/[^/?#]+/.exec(path);
	if(match) {
		return location.origin + path.substring(0,match.index + match[0].length) + "/";
	}
	return location.href.split("#")[0];
}

/*
Inject the base of the reader into an html application that does not name
one already, so that its relative resources keep working when it is
loaded from a tiddler path
*/
function withBase(html) {
	if(/<base\b/i.test(String(html))) {
		return html;
	}
	var base = getBaseHref().replace(/&/g,"&amp;").replace(/"/g,"&quot;").replace(/</g,"&lt;"),
		tag = '<base href="' + base + '">';
	if(/<head\b[^>]*>/i.test(String(html))) {
		return String(html).replace(/<head\b[^>]*>/i,function(match) {
			return match + tag;
		});
	}
	return tag + String(html);
}

/*
Fetch the bodies of the Hive posts that the tiddler transcludes in body
mode. The bodies are needed before the story is opened, so that an html
post can replace the document instead of appearing as a tiddler
*/
function loadTranscludedPosts(text,config,callback) {
	var HiveLink = require("$:/plugins/tiddlywiki/hive/hivelink.js"),
		util = require("$:/plugins/tiddlywiki/hive/hiveutil.js"),
		refs = util.collectHivePostReferences(text).slice(0,20),
		posts = {},
		pending = refs.length;
	if(!pending) {
		return callback(null,posts);
	}
	refs.forEach(function(ref) {
		HiveLink.loadBody(ref.author,ref.permlink,{rpc: config.rpc},function(err,result) {
			if(!err && result) {
				posts[util.getHivePostKey(ref.author,ref.permlink)] = result;
			}
			pending--;
			if(pending === 0) {
				callback(null,posts);
			}
		});
	});
}

/*
Show a short, non-blocking notice for a wiki that will be created at an
address whose root post does not exist yet. The status tiddler also carries
the message for the control panel, but a reader who has just opened the app
would not see it there.
*/
function showNotice(message) {
	try {
		if(typeof document === "undefined" || !document.body || !document.createElement) {
			return;
		}
		var banner = document.createElement("div");
		banner.className = "tc-hive-notice";
		banner.setAttribute("role","status");
		banner.style.cssText = "position:fixed;top:0;left:0;right:0;z-index:10000;padding:.65rem 1rem;" +
			"background:#eef5ff;color:#12345b;border-bottom:1px solid #b9d4f5;font:500 .9rem/1.4 system-ui,sans-serif;";
		banner.textContent = message;
		document.body.insertBefore(banner,document.body.firstChild);
	} catch(err) {
		// The status tiddler still holds the message
	}
}

/*
Replace the document with an html application that was loaded into a
tiddler. The document stays on the origin of the shim, so that the
application keeps its real origin, its storage and the Hive Keychain
extension
*/
function showHtmlApplication(html) {
	try {
		document.open();
		document.write(withBase(html));
		document.close();
		return true;
	} catch(err) {
		return false;
	}
}

exports.startup = function() {
	var root = getRoot();
	if(!root) {
		return;
	}
	var HiveStore = require("$:/plugins/tiddlywiki/hive/hivestore.js").HiveStore,
		HiveApi = require("$:/plugins/tiddlywiki/hive/hiveapi.js").HiveApi,
		util = require("$:/plugins/tiddlywiki/hive/hiveutil.js"),
		target = getTarget(root),
		// The boot-time restore reads this marker from the Indexed database
		// before the root post is looked up. Remember it here, because
		// adopting a missing root sets it for a wiki that is new.
		localWiki = $tw.wiki.getTiddlerText(util.LOCAL_WIKI_TITLE) === "yes",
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
	// not contain can be removed. The boot-time Indexed database restore
	// has already added this browser's working copy, and its titles are
	// recorded in $tw.boot.preloadDirty: those must never be treated as
	// packaged shell defaults.
	var restoredTitles = {};
	($tw.boot.preloadDirty || []).forEach(function(title) {
		restoredTitles[title] = true;
	});
	var preloaded = [];
	$tw.wiki.allTitles().forEach(function(title) {
		if(title.charAt(0) === "$" || restoredTitles[title]) {
			return;
		}
		var tiddler = $tw.wiki.getTiddler(title);
		if(tiddler) {
			preloaded.push({title: title,tiddler: tiddler});
		}
	});
	/*
	If the addressed tiddler is an html application, or resolves to one
	through ordinary transclusions or the body mode of hivelink, replace the
	document with it. Otherwise call onNone so the caller opens the story.
	This works for tiddlers from the chain and for tiddlers restored from
	the Indexed database of an unpublished wiki.
	*/
	var openTargetHtml = function(name,onNone) {
		if(!name) {
			return onNone();
		}
		var first = util.expandTiddlerTransclusions($tw.wiki,name);
		if(!first || !first.found) {
			return onNone();
		}
		loadTranscludedPosts(first.text,config,function(err,posts) {
			var resolved = util.expandTiddlerTransclusions($tw.wiki,name,{posts: posts || {}});
			if(resolved && resolved.isHtml && showHtmlApplication(resolved.text)) {
				return;
			}
			onNone();
		});
	};
	// The keychain is not needed for loading. Reading the root post first
	// keeps an html application from being treated as a wiki just because it
	// is served at a rooted address; only the /wiki/ route or a post whose
	// metadata declares a wiki root or tiddler asks for the wiki application.
	var loadWiki = function() {
	store.load("@" + root.author + "/" + root.permlink,{createIfMissing: true,tiddler: target},function(err,result) {
		if(err) {
			store.setStatus("Error: " + err);
			$tw.utils.error("Hive: " + err);
			return;
		}
		if(result && result.created) {
			// The address names a root post that does not exist yet. A marker
			// in the Indexed database means that this browser has already
			// started a wiki there: continue that work instead of overlaying
			// it with the tiddlers of the shell.
			if(previousSidebar) {
				$tw.wiki.addTiddler(previousSidebar);
			} else {
				$tw.wiki.deleteTiddler("$:/state/sidebar");
			}
			if(!localWiki) {
				var message = "The Hive post @" + result.author + "/" + result.permlink +
					" does not exist yet. A new wiki will be created there: saving this wiki publishes its root post at that address.";
				store.setStatus(message);
				showNotice(message);
				$tw.utils.log("Hive: " + message);
				return;
			}
			// The local marker was restored at boot, so the content tiddlers
			// of this wiki are already in the wiki. Remove the packaged
			// defaults that were not overwritten and open the local work.
			preloaded.forEach(function(entry) {
				var current = $tw.wiki.getTiddler(entry.title);
				if(current && current.isEqual(entry.tiddler)) {
					$tw.wiki.deleteTiddler(entry.title);
				}
			});
			var localMessage = "Continuing the wiki @" + result.author + "/" + result.permlink +
				" that is saved in this browser. It has not been published to Hive yet; saving it publishes the root post at that address.";
			store.setStatus(localMessage);
			$tw.utils.log("Hive: " + localMessage);
			openTargetHtml(target,function() {
				var localTitles = $tw.wiki.allTitles().filter(function(title) {
						return title.charAt(0) !== "$";
					}),
					openLocal = target && $tw.wiki.getTiddler(target) ? [target] :
						($tw.wiki.getTiddler("Home") ? ["Home"] : (localTitles.length ? [localTitles[0]] : []));
				$tw.wiki.addTiddler({title: "$:/DefaultTiddlers",text: $tw.utils.stringifyList(openLocal)});
				$tw.wiki.addTiddler({title: "$:/StoryList",list: openLocal});
				$tw.wiki.addTiddler(new $tw.Tiddler({title: "$:/config/tiddlywiki/hive/permalink",text: "@" + result.author + "/" + result.permlink}));
			});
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
		// Open the tiddler that the rooted address or the uri fragment
		// names - the core has opened a fragment at startup, and this
		// callback would otherwise replace the story with the home
		// tiddler. Without a target, or when the tiddler was not
		// published, the home tiddler is opened. When the target or the
		// chain of its transclusions resolves to an html application, the
		// application is loaded into the top frame instead
		var finish = function() {
			var open = target && $tw.wiki.getTiddler(target) ? [target] : ($tw.wiki.getTiddler("Home") ? ["Home"] : []);
			$tw.wiki.addTiddler({title: "$:/DefaultTiddlers",text: $tw.utils.stringifyList(open)});
			$tw.wiki.addTiddler({title: "$:/StoryList",list: open});
			// Pin the location of the wiki in the settings, so that a save
			// operates on this wiki and a load with an empty field reloads it
			$tw.wiki.addTiddler(new $tw.Tiddler({title: "$:/config/tiddlywiki/hive/permalink",text: "@" + root.author + "/" + root.permlink}));
			$tw.utils.log("Hive: " + store.getStatusText());
		};
		openTargetHtml(target,finish);
	});
	};
	if(root.wikiRoute === true) {
		loadWiki();
		return;
	}
	store.api.getContent(root.author,root.permlink,function(err,content) {
		if(err || !content) {
			// A missing post on a plain rooted address is an application or
			// an ordinary post, not a wiki that should be created here
			return;
		}
		if(!util.isWikiMetadata(store.getTw5Metadata(content))) {
			return;
		}
		loadWiki();
	});
};
