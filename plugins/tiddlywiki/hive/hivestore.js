/*\
title: $:/plugins/tiddlywiki/hive/hivestore.js
type: application/javascript
module-type: library

The Hive storage plugin: saving a wiki to Hive as a post with one reply per
tiddler, and loading it back again.

The canonical representation of a tiddler is stored in the json_metadata of
its reply. The body of the reply holds a markdown rendering of the tiddler
so that the wiki remains readable in a plain markdown viewer.

\*/
(function(){

	/*jslint node: true, browser: true */
	/*global $tw: false */
	"use strict";

	var util = require("$:/plugins/tiddlywiki/hive/hiveutil.js"),
		HiveApi = require("$:/plugins/tiddlywiki/hive/hiveapi.js").HiveApi;

	/*
Maximum size of the json_metadata of a post
*/
	var MAX_METADATA_LENGTH = 60000;

	/*
Maximum size of the text of a single part of a tiddler
*/
	var MAX_TEXT_LENGTH = 40000;

	var CONFIG_PREFIX = "$:/config/tiddlywiki/hive/",
		DEFAULT_PREFIX = "$:/plugins/tiddlywiki/hive/",
		STATUS_TIDDLER = "$:/state/tiddlywiki/hive/status",
		REMOTE_TIDDLER = "$:/config/tiddlywiki/hive/remote",
		// The record of the proposals of the wiki: one entry per proposal
		// reply with its status. The statuses are kept in this tiddler so
		// that the curation of the owner survives a reload, and the
		// decisions are broadcast to the chain as well
		PROPOSALS_TIDDLER = "$:/config/tiddlywiki/hive/proposals",
		// The generated listing of the proposals, regenerated whenever the
		// record changes. It is not called "Hive proposals" because a
		// proposal of the Hive is the name of a draw from the Decentralized
		// Hive Fund
		PROPOSAL_LIST_TIDDLER = "Contributions",
		// The tiddler of the old name of the listing, which is removed
		// when the listing is regenerated
		LEGACY_PROPOSAL_LIST_TIDDLER = "Hive proposals";

	/*
Return whether the title of a tiddler is one that the plugin generates:
the listing of the proposals or the transient tiddler of a proposal of
another account, which is titled "Tiddler (proposal by author)". These
tiddlers are never published, and the replies that hold them are not
loaded, because a broad publish filter must not broadcast them
*/
	var isManagedTitle = function(title) {
		return title === PROPOSAL_LIST_TIDDLER || title === LEGACY_PROPOSAL_LIST_TIDDLER || /\((?:proposal|reply) by .*\)$/.test(title);
	};

	/*
Whether the part and the metadata of the reply on the chain hold the same
content once the fields that are not published are ignored on both sides:
the settings of an image are not part of the payload (see getTiddlerPayload),
and the url of the hosted copy is not part of the payload of an image that
is stored on the chain, where the hosted copy exists in addition to the
copy of the chain. The dates are the dates of the reply on both sides,
because they are not part of the published content either. This catches a
copy that was published by an earlier version of the app, whose payload
still carried the settings of the image
*/
	/*
	Whether two payload-shaped objects hold the same content once the given
	fields are ignored on both sides. The objects hold the title, text,
	fields, tags, part and parts of the content. The dates are compared as
	they are given, so that a caller can pin the dates of both sides to the
	same value when the dates are not part of the comparison
	*/
	var sameContent = function(left,right,ignoreFields) {
		function normalize(fields) {
			var result = {};
			Object.keys(fields || {}).forEach(function(name) {
				if(ignoreFields.indexOf(name) === -1) {
					result[name] = fields[name];
				}
			});
			return result;
		}
		function side(o) {
			return util.canonicalJSON({
				title: o.title,
				text: String(o.text || ""),
				fields: normalize(o.fields),
				tags: o.tags || [],
				part: o.part || 1,
				parts: o.parts || 1,
				created: o.created || "",
				modified: o.modified || ""
			});
		}
		return side(left) === side(right);
	};

	/*
	Whether the part and the metadata of the reply on the chain hold the same
	content once the fields that are not published are ignored on both sides:
	the settings of an image are not part of the payload (see getTiddlerPayload),
	and the url of the hosted copy is not part of the payload of an image that
	is stored on the chain, where the hosted copy exists in addition to the
	copy of the chain. The dates are the dates of the reply on both sides,
	because they are not part of the published content either. This catches a
	copy that was published by an earlier version of the app, whose payload
	still carried the settings of the image
	*/
	var contentIsSame = function(part,remoteMetadata) {
		var ignore = util.LOCAL_IMAGE_FIELDS.slice();
		if(String(part.text || "")) {
		// A copy on the chain is not about the hosted copy: its url is
		// ignored. An image that is not stored on the chain keeps the url
		// of its hosted copy, from which the readers load the image
			ignore.push(util.IMAGE_URL_FIELD);
		}
		return sameContent(
			{title: part.title,text: part.text,fields: part.fields,tags: part.tags,part: part.part,parts: part.parts,created: remoteMetadata.created,modified: remoteMetadata.modified},
			{title: remoteMetadata.title,text: remoteMetadata.text,fields: remoteMetadata.fields,tags: remoteMetadata.tags,part: remoteMetadata.part,parts: remoteMetadata.parts,created: remoteMetadata.created,modified: remoteMetadata.modified},
			ignore);
	};

	/*
Construct a store
*/
	function HiveStore(options) {
		options = options || {};
		this.wiki = options.wiki;
		this.logger = options.logger || null;
		this.api = options.api || null;
		this.keychain = options.keychain || null;
	}

	/*
Return the value of a configuration item, falling back to the default
provided by the plugin
*/
	HiveStore.prototype.getConfigText = function(name,defaultValue) {
		var text = this.wiki.getTiddlerText(CONFIG_PREFIX + name);
		if(!text) {
			text = this.wiki.getTiddlerText(DEFAULT_PREFIX + name);
		}
		if(text === undefined || text === null || text === "") {
			text = defaultValue === undefined ? "" : defaultValue;
		}
		// Configuration tiddlers store single line values, strips any
		// trailing newlines that come with the stored text
		text = text.replace(/[\r\n]+$/,"");
		return text;
	};

	/*
Return the RPC endpoint named by the address of the app, if any. A testnet
or a local node can be selected with ?rpc= without changing the published
wiki, so that the same app works against the chain that serves it.
*/
	function getRpcOverride() {
		if(typeof window === "undefined" || !window.location) {
			return "";
		}
		try {
			return new URLSearchParams(window.location.search).get("rpc") || "";
		} catch(err) {
			return "";
		}
	}

	/*
Return the configuration of the plugin
*/
	HiveStore.prototype.getConfig = function() {
		var config = {
			account: this.getConfigText("account",""),
			rpc: getRpcOverride() || this.getConfigText("rpc",HiveApi.DEFAULT_RPC),
			category: this.getConfigText("category","tiddlywiki"),
			nesting: this.getConfigText("nesting","path"),
			publishFilter: this.getConfigText("publish-filter","[is[tiddler]] -[prefix[$:/]] +[sort[title]]"),
			frontEnd: this.getConfigText("front-end","https://hive.blog"),
			appUrl: this.getConfigText("app-url",""),
			canonicalUrl: this.getConfigText("canonical-url",""),
			tags: this.getConfigText("tags",""),
			pullMode: this.getConfigText("pull-mode","overwrite")
		};
		return config;
	};

	/*
Return the tags that a Hive post of the wiki carries. The category of the
root post is a tag of the Hive as well, so a root post always names it
first. The tags of the replies and of the other posts are the configured
tags only
*/
	HiveStore.prototype.getPostTags = function(config,includeCategory) {
		var tags = util.parseTagList(config.tags);
		if(includeCategory) {
			var category = String(config.category || "").trim();
			if(category) {
				// The category is the first tag of a Hive post, even when
				// the configured tags name it further down the list
				tags = tags.filter(function(tag) {
					return tag !== category;
				});
				tags.unshift(category);
			}
		}
		return tags;
	};

	/*
Return the json_metadata of a post: the versioned identifier of the app,
the markdown format of the body, the address of the reader and the tags that
the wiki configures, in addition to the payload of the post
*/
	HiveStore.prototype.makePostMetadata = function(options) {
		options = options || {};
		var metadata = {
			app: util.getAppIdentifier(this.wiki),
			format: "markdown"
		};
		if(options.canonicalUrl) {
			metadata.canonical_url = options.canonicalUrl;
		}
		if(options.tags && options.tags.length) {
			metadata.tags = options.tags.slice(0);
		}
		if(options.tw5) {
			metadata.tw5 = options.tw5;
		}
		return metadata;
	};

	/*
Return the identifier of this wiki. It is created the first time it is
needed and then kept in the wiki so that the permlinks of the posts stay
the same
*/
	HiveStore.prototype.getWikiId = function() {
		var id = this.wiki.getTiddlerText(CONFIG_PREFIX + "wiki-id");
		if(!id) {
			id = util.generateId();
			this.wiki.addTiddler(new $tw.Tiddler({title: CONFIG_PREFIX + "wiki-id",text: id}));
		}
		return id;
	};

	/*
Return the title of this wiki
*/
	HiveStore.prototype.getWikiTitle = function() {
		var title = this.wiki.getTiddlerText("$:/SiteTitle");
		if(!title) {
			title = this.wiki.getTiddlerText("title");
		}
		return title || "TiddlyWiki";
	};

	/*
Return the state of the last save, or null if the wiki has not been saved
*/
	HiveStore.prototype.getRemoteState = function() {
		var text = this.wiki.getTiddlerText(REMOTE_TIDDLER);
		if(!text) {
			return null;
		}
		try {
			return JSON.parse(text);
		} catch(e) {
			return null;
		}
	};

	/*
Return the text of the status tiddler
*/
	HiveStore.prototype.getStatusText = function() {
		return this.wiki.getTiddlerText(STATUS_TIDDLER) || "";
	};

	/*
Record the state of the last save
*/
	HiveStore.prototype.setRemoteState = function(state) {
		this.wiki.addTiddler(new $tw.Tiddler({
			title: REMOTE_TIDDLER,
			text: JSON.stringify(state,undefined,"  "),
			saved: state.saved || "",
			url: state.url || ""
		}));
	};

	/*
Update the status tiddler that is shown in the control panel
*/
	HiveStore.prototype.setStatus = function(text) {
		this.wiki.addTiddler(new $tw.Tiddler({title: STATUS_TIDDLER,text: text || ""}));
	};

	/*
Return the list of tiddlers that exceeded the size limits of a Hive post
during the build of the operations of the last save
*/
	HiveStore.prototype.getOverLimitTiddlers = function() {
		return this.overLimitTitles || [];
	};

	/*
Return the permlink of the root post of this wiki
*/
	HiveStore.prototype.getRootPermlink = function(wikiId,wikiTitle) {
		var remote = this.getRemoteState();
		if(remote && remote.wikiid === wikiId && remote.permlink) {
			return remote.permlink;
		}
		return util.getRootPermlink(wikiId,wikiTitle);
	};

	/*
Return the url of a post
*/
	HiveStore.prototype.getUrl = function(config,permlink,author) {
		return config.frontEnd + "/@" + (author || config.account) + "/" + permlink;
	};

	/*
Return the canonical url of a wiki post: the address of the reader, with
the root post as the path when the app is rooted, or as the root query
parameter when the app is a standalone file. The address of the reader is
the configured canonical url, then the configured app url, then the address
that the wiki remembers, so that the app does not depend on the host that
serves it and a save does not derive the bodies from the address of the
browser. Tiddler replies additionally carry the tiddler title as the uri
fragment of the root url
*/
	HiveStore.prototype.makeCanonicalUrl = function(config,rootPermlink,fragment,author,baseOverride) {
		var remote = this.getRemoteState() || {},
			root = "@" + (author || config.account) + "/" + rootPermlink,
			// The canonical url is stored with the wiki, so that opening the
			// app at another address of the same wiki - a root query instead
			// of a rooted path, or a different prefix - does not change the
			// bodies that are published. The configured app url wins, then
			// the address that the wiki remembers, then the current address
			base = String(config.canonicalUrl || config.appUrl || baseOverride || remote.canonicalUrl || "").trim(),
			origin = "",
			path = "";
		try {
			origin = window.location.origin;
			path = String(window.location.pathname || "").replace(/\/+$/,"");
		} catch(err) {
			origin = "";
			path = "";
		}
		var url;
		if(!base && /\/@[^/]+\/[^/]+$/.test(path)) {
		// The app is served in a rooted mode: its own address names the
		// root, and the root segments are replaced by the root that is
		// being published. A new wiki is published at a new permalink
		// while the app still shows the address of the previous wiki
			url = origin + path.replace(/\/@[^/]+\/[^/]+$/,"") + "/" + root;
		} else {
			if(!base) {
				base = origin + path;
			}
			url = base;
			// A base that already names the root, either as a rooted path
			// or with the root query parameter, is used as it is
			if(!/\/@[^/]+\/[^/]+$/.test(url) && !/[?&]root=/.test(url)) {
				url += (url.indexOf("?") === -1 ? "?" : "&") + "root=" + encodeURIComponent(root);
			}
		}
		if(fragment) {
			url += "#" + encodeURIComponent(fragment);
		}
		return url;
	};

	/*
	Return the canonical url of the loaded wiki as it is remembered: the
	address that the wiki was loaded from or saved with. The root post
	carries the same url in its metadata, so a wiki that is opened on
	another device or at another alias of the same wiki keeps publishing
	the same bodies
	*/
	HiveStore.prototype.getCanonicalBase = function(rootContent) {
		var remote = this.getRemoteState() || {},
			metadata = this.parseMetadata(rootContent);
		// The root post is authoritative when it carries an address, so
		// that the bodies match the copies that are on the chain
		return String((metadata && metadata.canonical_url) || remote.canonicalUrl || "").trim();
	};

	/*
Parse the json_metadata of a post
*/
	HiveStore.prototype.parseMetadata = function(content) {
		if(!content || !content.json_metadata) {
			return null;
		}
		var text = content.json_metadata;
		if(typeof text === "object") {
			return text;
		}
		try {
			return JSON.parse(text);
		} catch(e) {
			return null;
		}
	};

	/*
Return the tw5 metadata of a post, or null
*/
	HiveStore.prototype.getTw5Metadata = function(content) {
		var metadata = this.parseMetadata(content);
		if(!metadata || !metadata.tw5) {
			return null;
		}
		return metadata.tw5;
	};

	/*
Split a payload into parts that fit within the size limits of Hive
*/
	HiveStore.prototype.splitPayload = function(payload) {
		var parts = [],
			text = payload.text || "",
			chunkSize = MAX_TEXT_LENGTH,
			index,
			part;
		while(text.length > MAX_TEXT_LENGTH) {
			parts.push(text.substring(0,chunkSize));
			text = text.substring(chunkSize);
		}
		parts.push(text);
		for(index = 0; index < parts.length; index++) {
			part = {
				title: payload.title,
				text: parts[index],
				fields: payload.fields,
				tags: payload.tags,
				created: payload.created,
				modified: payload.modified,
				part: index + 1,
				parts: parts.length
			};
			// The hash is computed before the type attribute is added, so
			// that replies published by earlier versions of the plugin that
			// did not write a type have the same hash
			part.hash = util.getPayloadHash(part);
			if(JSON.stringify({app: util.getAppIdentifier(this.wiki),format: "markdown",tw5: part}).length > MAX_METADATA_LENGTH) {
			// The fields are too big to be stored in a single reply, drop them
				part.fields = {};
				part.hash = util.getPayloadHash(part);
			}
			part.type = "tiddler";
			parts[index] = part;
		}
		return parts;
	};

	/*
Return the list of tiddlers that should be published. The tiddlers that
the plugin generates - the listing of the proposals and the transient
tiddlers of the proposals and of the replies of the other accounts, which
carry the tag of the proposals or of the replies - are never published,
whatever the publish filter is
*/
	HiveStore.prototype.getPublishTitles = function(config) {
		var self = this,
			titles = this.wiki.filterTiddlers(config.publishFilter).filter(function(title) {
				if(isManagedTitle(title)) {
					return false;
				}
				var tiddler = self.wiki.getTiddler(title),
					fields = tiddler ? tiddler.fields : {},
					tags = $tw.utils.isArray(fields.tags) ? fields.tags : [];
				// The settings and the state of the wiki are system
				// tiddlers. They belong to each reader, so they are never
				// published, even when a broad publish filter selects them.
				// The registry of the images is the one system tiddler that
				// travels with the wiki
				if(title.indexOf("$:/") === 0 && title !== util.IMAGE_REGISTRY_TITLE) {
					return false;
				}
				// A draft is a transient edit of another tiddler, not content
				// of the wiki: its title is a normal title such as
				// "Draft of 'Contributions'", so the publish filter would
				// otherwise publish the unsaved edit as a tiddler of its own
				if(fields["draft.of"] !== undefined || fields["draft.title"] !== undefined) {
					return false;
				}
				return tags.indexOf(util.COMMENT_TAG) === -1 && tags.indexOf(util.REPLY_TAG) === -1;
			});
		// The registry of the hosted copies of the images is a system tiddler
		// that the publish filter does not match. It is published with the
		// wiki when it exists, so that the urls and the settings of the
		// images are portable: a wiki that is loaded on another device
		// restores them from the registry
		if(this.wiki.getTiddler(util.IMAGE_REGISTRY_TITLE) && titles.indexOf(util.IMAGE_REGISTRY_TITLE) === -1) {
			titles.push(util.IMAGE_REGISTRY_TITLE);
		}
		return titles;
	};

	/*
Build the hierarchy of the published tiddlers so that replies can be
nested underneath their parents
*/
	HiveStore.prototype.buildTree = function(titles,config) {
		var self = this,
			byTitle = {},
			nodes = {};
		titles.forEach(function(title) {
			byTitle[title] = true;
			nodes[title] = {title: title,children: [],parent: null,depth: 0};
		});
		if(config.nesting === "path") {
			titles.forEach(function(title) {
				var tiddler = self.wiki.getTiddler(title),
					parentTitle = self.getParentTitle(tiddler,byTitle);
				if(parentTitle) {
					nodes[title].parent = nodes[parentTitle];
					nodes[parentTitle].children.push(nodes[title]);
				}
			});
		}
		// Compute the depth of each node
		function setDepth(node,depth) {
			node.depth = depth;
			node.children.forEach(function(child) {
				setDepth(child,depth + 1);
			});
		}
		titles.forEach(function(title) {
			if(!nodes[title].parent) {
				setDepth(nodes[title],0);
			}
		});
		return nodes;
	};

	/*
Return the tiddlers in an order in which parents come before their children
*/
	HiveStore.prototype.orderTitles = function(titles,config) {
		if(config.nesting !== "path") {
			return titles.slice(0);
		}
		var nodes = this.buildTree(titles,config),
			result = [];
		function visit(node) {
			result.push(node.title);
			node.children.forEach(visit);
		}
		titles.forEach(function(title) {
			if(!nodes[title].parent) {
				visit(nodes[title]);
			}
		});
		return result;
	};

	/*
Retrieve only the direct replies of a post. A reader that asks for a single
tiddler needs the tiddler replies of the root post only: the published
tiddlers are all direct replies, and the children of a tiddler are comments
and proposals that the reader does not need
*/
	HiveStore.prototype.getRootReplies = function(author,permlink,callback) {
		this.api.getReplies(author,permlink,function(err,replies) {
			callback(err,replies || []);
		});
	};

	/*
Retrieve all the replies of a post, including the replies of the replies.
The Hive api only returns the direct replies of a post, so the replies that
have children of their own have to be fetched as well
*/
	HiveStore.prototype.getAllReplies = function(author,permlink,callback) {
		var self = this,
			all = [],
			pending = 0,
			failed = false;
		function finish(err) {
			if(err && !failed) {
				failed = true;
				return callback(err);
			}
			pending--;
			if(pending === 0 && !failed) {
				callback(null,all);
			}
		}
		function fetch(author,permlink) {
			pending++;
			self.api.getReplies(author,permlink,function(err,replies) {
				if(err) {
					return finish(err);
				}
				replies = replies || [];
				all = all.concat(replies);
				// Only the replies that have children of their own have to be
				// looked at
				replies.forEach(function(reply) {
					if(reply.children && reply.children > 0) {
						fetch(reply.author,reply.permlink);
					}
				});
				finish();
			});
		}
		fetch(author,permlink);
	};

	/*
Prepare the operations for saving the wiki to Hive. The callback is
invoked with (err,operations,context). No keychain is required, so the
result can also be used to review the operations before broadcasting
them
*/
	HiveStore.prototype.prepareOperations = function(callback) {
		var self = this,
			config = this.getConfig();
		callback = callback || function() {};
		if(!config.account) {
			return callback("No Hive account name has been configured. Please enter your Hive account name in the control panel.");
		}
		// The wiki that is operated on is the wiki of the last load: its
		// root post belongs to the account that published it, which may
		// be a different account than the configured one. A wiki that has
		// never been loaded is the wiki of the configured account
		var remote = this.getRemoteState() || {},
			owner = remote.author || config.account,
			wikiId = remote.wikiid || this.getWikiId(),
			wikiTitle = this.getWikiTitle(),
			rootPermlink = remote.permlink || util.getRootPermlink(wikiId,wikiTitle),
			titles = this.getPublishTitles(config);
		this.setStatus("Reading the current state of the post " + rootPermlink + "...");
		this.api.getContent(owner,rootPermlink,function(err,rootContent) {
			if(err) {
				self.setStatus("");
				return callback(err);
			}
			self.getAllReplies(owner,rootPermlink,function(err,replies) {
				if(err) {
					self.setStatus("");
					return callback(err);
				}
				var chainAuthor = rootContent ? String(rootContent.author || "").toLowerCase() : null,
					// The author of the chain post is authoritative, but the
					// pinned author is kept when the chain has no root post,
					// for example when the wiki has not been published yet
					effectiveOwner = chainAuthor || owner;
				// The images whose autoupload is enabled are hosted before
				// the operations are built, because the bodies of the posts
				// reference the url of the hosted copy
				self.uploadPendingImages(config,titles,function(err,uploads) {
					if(err) {
						self.setStatus("");
						return callback(err);
					}
					// The copies of the images that are stored on the chain
					// are scaled and re-encoded by the image settings
					self.prepareImagePayloads(config,titles,function(err,images) {
						if(err) {
							self.setStatus("");
							return callback(err);
						}
						// The upload of the images and the sync of the payloads
						// may have created or updated the registry of the hosted
						// copies of the images, and the list of the titles was
						// read before the uploads: the registry is published
						// with this save
						if(self.wiki.getTiddler(util.IMAGE_REGISTRY_TITLE) && titles.indexOf(util.IMAGE_REGISTRY_TITLE) === -1) {
							titles.push(util.IMAGE_REGISTRY_TITLE);
						}
						self.buildOperations(config,effectiveOwner,wikiId,wikiTitle,rootPermlink,rootContent,replies,titles,function(err,operations,mode) {
							if(err) {
								self.setStatus("");
								return callback(err);
							}
							callback(null,operations,{config: config,owner: effectiveOwner,wikiId: wikiId,wikiTitle: wikiTitle,rootPermlink: rootPermlink,titles: titles,mode: mode,images: images,uploads: uploads,canonicalBase: self.getCanonicalBase(rootContent)});
						});
					});
				});
			});
		});
	};

	/*
Save the wiki to Hive. The callback is invoked with (err,result)
*/
	HiveStore.prototype.save = function(callback) {
		var self = this;
		callback = callback || function() {};
		if(!this.keychain) {
			return callback("The Hive Keychain browser extension is not available");
		}
		this.prepareOperations(function(err,operations,context) {
			if(err) {
				return callback(err);
			}
			if(!operations.length) {
				self.setStatus("Nothing to save, the post " + context.rootPermlink + " is up to date");
				return callback(null,{permlink: context.rootPermlink,operations: 0});
			}
			// The resource credits of the account are read before the
			// transactions are broadcast, so that a save that would cost
			// more than the account can spend is stopped with a clear
			// message instead of a chain error
			self.getRcStatus(context.config,function(err,rc) {
				var rcBefore = err ? null : rc;
				if(err) {
					self.api.log("Cannot read the resource credits: " + err);
				}
				self.broadcastOperations(context.config,operations,rcBefore,function(err,results) {
					if(err) {
						self.setStatus("");
						return callback(err);
					}
					// The address of the reader is remembered with the wiki, so
					// that a later preview or save does not derive it from the
					// address of the browser again
					var rememberCanonicalUrl = function(state) {
						var url = self.makeCanonicalUrl(context.config,context.rootPermlink,undefined,undefined,context.canonicalBase);
						if(/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
							state.canonicalUrl = url;
						}
						return state;
					};
					if(context.mode === "propose") {
						// The changes were broadcast as proposals for the owner of
						// the wiki. Record them, so that a save that is retried
						// before the chain has indexed the proposals does not
						// propose the same content again. The state of the wiki
						// itself is not changed: the wiki still belongs to its owner
						var state = self.getRemoteState() || {};
						state.proposals = state.proposals || {};
						operations.forEach(function(operation) {
							var metadata = self.getTw5Metadata(operation);
							if(metadata && metadata.hash) {
								state.proposals[metadata.hash] = metadata.title;
							}
						});
						self.setRemoteState(rememberCanonicalUrl(state));
						var proposeText = "Proposed " + operations.length + " change(s) to the wiki of @" + context.owner + ". The owner can approve the proposals and publish them.";
						var proposeOverLimit = self.getOverLimitTiddlers() || [];
						if(proposeOverLimit.length) {
							proposeText += " The following tiddler(s) exceeded the limits of a Hive post and were truncated: " + proposeOverLimit.join(", ");
						}
						if(context.uploads && context.uploads.length) {
							proposeText += " The hosted copies of these image(s) were uploaded: " + context.uploads.join(", ");
						}
						self.setStatus(proposeText);
						return callback(null,{permlink: context.rootPermlink,operations: operations.length,results: results,proposed: true,warnings: proposeOverLimit,uploads: context.uploads});
					}
					var state = self.getRemoteState() || {};
					state.wikiid = context.wikiId;
					state.permlink = context.rootPermlink;
					state.url = self.getUrl(context.config,context.rootPermlink);
					state.saved = $tw.utils.stringifyDate(new Date());
					state.tiddlers = self.getPublishedTiddlers(context.wikiId,context.titles);
					self.setRemoteState(rememberCanonicalUrl(state));
					var statusText = "Saved " + operations.length + " operation(s) to " + self.getUrl(context.config,context.rootPermlink);
					var overLimit = self.getOverLimitTiddlers() || [];
					if(overLimit.length) {
					// Warn about the tiddlers that would exceed the limits of a Hive post
						statusText += " The following tiddler(s) exceeded the limits of a Hive post and were truncated: " + overLimit.join(", ");
					}
					if(context.uploads && context.uploads.length) {
						statusText += " The hosted copies of these image(s) were uploaded: " + context.uploads.join(", ");
					}
					self.setStatus(statusText);
					callback(null,{permlink: context.rootPermlink,operations: operations.length,results: results,warnings: overLimit,uploads: context.uploads});
					// The cost of the save is measured in mana per byte, so that
					// the next save can stop before it exceeds the credits
					self.measureRcCost(context.config,operations,rcBefore);
				});
			});
		});
	};

	/*
Measure the cost of a finished save in mana per byte, so that the next
save can estimate what it costs and stop before the account runs out of
resource credits. The callback style api is not needed, the measurement is
stored with the remote state in the background
*/
	HiveStore.prototype.measureRcCost = function(config,operations,rcBefore) {
		var self = this;
		if(!rcBefore || !rcBefore.current) {
			return;
		}
		var bytes = 0;
		operations.forEach(function(operation) {
			bytes += util.getOperationSize(operation);
		});
		if(!bytes) {
			return;
		}
		this.getRcStatus(config,function(err,rc) {
			if(err || !rc || rc.current > rcBefore.current) {
				return;
			}
			var perByte = (rcBefore.current - rc.current) / bytes;
			if(perByte > 0) {
				var state = self.getRemoteState() || {};
				state.rcPerByte = perByte;
				state.rcMeasured = $tw.utils.stringifyDate(new Date());
				// The credits that were available are kept with the
				// measurement, so that the image previews can estimate the
				// cost of the copies of an image without reading the chain
				state.rc = {current: rc.current,max: rc.max};
				self.setRemoteState(state);
			}
		});
	};

	/*
Start a new wiki: forget the wiki that has been loaded or saved, so that
the next save publishes a new root post to the configured account. The
wiki id is regenerated, because a permlink of an account can only be used
once on the chain. The callback is invoked with (err)
*/
	HiveStore.prototype.newWiki = function(callback) {
		var config = this.getConfig();
		callback = callback || function() {};
		this.wiki.deleteTiddler(REMOTE_TIDDLER);
		this.wiki.deleteTiddler(CONFIG_PREFIX + "permalink");
		this.wiki.deleteTiddler(PROPOSALS_TIDDLER);
		this.wiki.deleteTiddler(PROPOSAL_LIST_TIDDLER);
		this.wiki.deleteTiddler(LEGACY_PROPOSAL_LIST_TIDDLER);
		this.wiki.addTiddler(new $tw.Tiddler({title: CONFIG_PREFIX + "wiki-id",text: util.generateId()}));
		this.setStatus("New wiki: the next save publishes a new root post to the account " + (config.account || "(no account configured)"));
		callback(null,{account: config.account});
	};

	/*
Return the record of the tiddlers that have been published, so that a
second save does not publish the same content again before the replies of
the first save have been indexed
*/
	HiveStore.prototype.getPublishedTiddlers = function(wikiId,titles) {
		var self = this,
			published = {};
		titles.forEach(function(title) {
			var tiddler = self.wiki.getTiddler(title);
			if(!tiddler) {
				return;
			}
			var payload = self.getImagePayload(tiddler),
				parts = self.splitPayload(payload),
				hashes = {};
			parts.forEach(function(part) {
				hashes[part.part] = part.hash;
			});
			published[title] = {
				permlink: util.getTiddlerPermlink(wikiId,title),
				hashes: hashes
			};
		});
		return published;
	};

	/*
Return the payload of a tiddler. The payload of an image is the copy that
is stored on the chain, which can be scaled down and re-encoded by the
image settings of the tiddler, while the tiddler itself keeps the original
*/
	HiveStore.prototype.getImagePayload = function(tiddler) {
		var cached = this._imagePayloads && this._imagePayloads[tiddler.fields.title];
		return cached || util.getTiddlerPayload(tiddler);
	};

	/*
Return the default image settings of the wiki, from the config tiddlers
*/
	HiveStore.prototype.getImageDefaults = function() {
		return {
			"hive-image-cdn-scale": this.getConfigText("image/cdn-scale",""),
			"hive-image-cdn-quality": this.getConfigText("image/cdn-quality",""),
			"hive-image-cdn-format": this.getConfigText("image/cdn-format",""),
			"hive-image-chain-scale": this.getConfigText("image/chain-scale",""),
			"hive-image-chain-quality": this.getConfigText("image/chain-quality",""),
			"hive-image-chain-format": this.getConfigText("image/chain-format",""),
			"hive-image-chain-external": this.getConfigText("image/chain-external",""),
			"hive-image-autoupload": this.getConfigText("image/autoupload","")
		};
	};

	/*
Prepare the payloads of the images of a save. The copy of an image that is
stored on the chain is scaled down and re-encoded by the image settings of
the tiddler, or left out entirely when the image is only hosted on the
image hoster of the Hive. The tiddler itself keeps the original image: the
hash of the transformed copy is kept in the field hive-image-chain-hash,
so that a tiddler that was loaded from the chain and already holds the
transformed copy is not transformed again. The callback is invoked with
(err,images) where the images hold the prepared settings of each image
*/
	/*
	Synchronize the registry of the hosted copies of the images with the
	image tiddlers of the wiki. The entry of an image holds the url and the
	hash of its hosted copy and a snapshot of the settings of the image, so
	that a wiki that is loaded on another device restores them. The entries
	of images that do not exist anymore are dropped, and the registry
	tiddler is written when its content changed
	*/
	HiveStore.prototype.syncImageRegistry = function() {
		var registryTiddler = this.wiki.getTiddler(util.IMAGE_REGISTRY_TITLE),
			entries = util.getImageRegistryEntries(registryTiddler ? String(registryTiddler.fields.text || "") : ""),
			changed = false,
			title,
			tiddler;
		for(title in entries) {
			tiddler = this.wiki.getTiddler(title);
			if(!tiddler || !util.isImageTiddler(tiddler)) {
			// The image of the entry does not exist anymore
				delete entries[title];
				changed = true;
			}
		}
		this.wiki.forEachTiddler(function(title,tiddler) {
			if(!util.isImageTiddler(tiddler)) {
				return;
			}
			var entry = util.makeImageRegistryEntry(tiddler,entries[title]);
			if(entry) {
				if(!entries[title] || util.canonicalJSON(entries[title]) !== util.canonicalJSON(entry)) {
					entries[title] = entry;
					changed = true;
				}
			} else if(entries[title]) {
			// The image carries neither a hosted copy nor settings anymore
				delete entries[title];
				changed = true;
			}
		});
		if(changed) {
			var fields = {title: util.IMAGE_REGISTRY_TITLE,type: "application/json",text: util.makeImageRegistryText(entries)};
			this.wiki.addTiddler(registryTiddler ? new $tw.Tiddler(registryTiddler,fields) : new $tw.Tiddler(fields));
		}
		return changed;
	};

	HiveStore.prototype.prepareImagePayloads = function(config,titles,callback) {
		var self = this,
			defaults = this.getImageDefaults(),
			images = [],
			pending = [];
		this._imagePayloads = {};
		// The registry of the hosted copies of the images is synchronized
		// with the image tiddlers before the payloads are built, so that an
		// image whose settings changed is published together with the
		// registry that carries its settings
		this.syncImageRegistry();
		titles.forEach(function(title) {
			var tiddler = self.wiki.getTiddler(title);
			if(!tiddler || !util.isImageTiddler(tiddler)) {
				return;
			}
			var settings = util.getImageSettings(tiddler,defaults);
			images.push({title: title,tiddler: tiddler,settings: settings});
			if(settings.external) {
			// No copy of the image is stored on the chain: the payload
			// holds the url of the hosted copy only, and the readers of
			// the wiki load the image from the hoster
				var payload = util.getTiddlerPayload(tiddler);
				payload.text = "";
				self._imagePayloads[title] = payload;
			} else if(util.imageNeedsTransform(tiddler,settings.chain)) {
				pending.push({title: title,tiddler: tiddler,settings: settings});
			}
		});
		var index = 0;
		function next() {
			if(index >= pending.length) {
				return callback(null,images);
			}
			var item = pending[index++],
				tiddler = item.tiddler,
				text = String(tiddler.fields.text || "");
			if(!text) {
			// An image without data cannot be transformed
				return next();
			}
			if(tiddler.fields[util.IMAGE_CHAIN_HASH_FIELD] === util.hashString(text)) {
			// The tiddler already holds the copy that is stored on the
			// chain, for example because it was loaded from the chain
				return next();
			}
			util.transformImage(text,tiddler.fields.type,{scale: item.settings.chain.scale,quality: item.settings.chain.quality,format: item.settings.chain.format},function(err,transformed) {
				if(err) {
					return callback("Cannot prepare the image " + item.title + " for the Hive: " + err);
				}
				if(transformed.changed) {
					var payload = util.getTiddlerPayload(tiddler),
						fields = $tw.utils.extend({},payload.fields);
					fields[util.IMAGE_SRC_HASH_FIELD] = util.hashString(text);
					fields[util.IMAGE_CHAIN_HASH_FIELD] = util.hashString(transformed.text);
					fields.type = transformed.type;
					payload.text = transformed.text;
					payload.fields = fields;
					self._imagePayloads[item.title] = payload;
				}
				next();
			});
		}
		next();
	};

	/*
Upload the copy of an image to the image hoster of the Hive. The upload
is signed with the posting key of the configured account: the signature
covers the challenge and the bytes of the image, and the Hive Keychain
asks the user for the permission to sign. The url of the uploaded image is
stored in the tiddler, and a second upload of an unchanged image is
skipped. The callback is invoked with (err,result)
*/
	HiveStore.prototype.uploadImage = function(config,title,callback) {
		var self = this,
			tiddler = this.wiki.getTiddler(title);
		if(!tiddler) {
			return callback("There is no tiddler " + title);
		}
		if(!util.isImageTiddler(tiddler)) {
			return callback("The tiddler " + title + " is not an image");
		}
		if(!String(tiddler.fields.text || "")) {
		// An image without data, for example a tiddler that was loaded
		// from the chain and holds the hosted copy only
			return callback("The image tiddler " + title + " holds no image data to upload");
		}
		if(!this.keychain) {
			return callback("The Hive Keychain browser extension is not available");
		}
		var settings = util.getImageSettings(tiddler,this.getImageDefaults());
		this.setStatus("Preparing the hosted copy of the image " + title + " ...");
		var host = String(this.getConfigText("image-host","https://images.hive.blog") || "https://images.hive.blog").trim().replace(/\/$/,"");
		var original = {text: String(tiddler.fields.text || ""),type: tiddler.fields.type};
		util.transformImage(original.text,original.type,{scale: settings.cdn.scale,quality: settings.cdn.quality,format: settings.cdn.format},function(err,transformed) {
			var text = original.text,
				type = original.type;
			if(err) {
			// An image that the browser cannot decode is uploaded as it is,
			// the hoster scales the images down itself
				self.setStatus("The image " + title + " cannot be scaled in the browser (" + err + "), it is uploaded as it is");
			} else {
				text = transformed.text;
				type = transformed.type || original.type;
			}
			var bytes = util.decodeBase64(text),
				cdnHash = util.hashString(text),
				typeInfo = $tw.config.contentTypeInfo[type] || {},
				extension = typeInfo.extension || "",
				filename = title.replace(/[^\w\-.]+/g,"-") + extension;
			if(tiddler.fields[util.IMAGE_CDN_HASH_FIELD] === cdnHash && tiddler.fields[util.IMAGE_URL_FIELD]) {
			// The same image is hosted already
				return callback(null,{url: tiddler.fields[util.IMAGE_URL_FIELD],unchanged: true});
			}
			// The hosted copy may be known by the registry of the hosted
			// copies already, for example when this wiki was loaded on
			// another device and the registry has restored the image without
			// the fields of its upload
			var registryTiddler = self.wiki.getTiddler(util.IMAGE_REGISTRY_TITLE),
				registryEntry = registryTiddler ? util.getImageRegistryEntries(String(registryTiddler.fields.text || ""))[title] : null;
			if(registryEntry && registryEntry.url && registryEntry.hash === cdnHash) {
				var hydration = util.getImageRegistryHydration(registryEntry,tiddler);
				if(hydration) {
					self.wiki.addTiddler(new $tw.Tiddler(tiddler,hydration));
				}
				return callback(null,{url: registryEntry.url,unchanged: true});
			}
			util.imageChallengeHash(bytes,function(err,hash) {
				if(err) {
					return callback(err);
				}
				// The signature covers the challenge and the bytes, and the
				// Hive Keychain signs the bytes of a serialized node buffer
				var prefix = new TextEncoder().encode(util.IMAGEHOSTER_CHALLENGE),
					challenge = new Uint8Array(prefix.length + bytes.length);
				challenge.set(prefix);
				challenge.set(bytes,prefix.length);
				self.setStatus("Waiting for the signature of the upload of " + title + " in the Hive Keychain ...");
				self.keychain.signBuffer(config.account,util.bufferJsonMessage(challenge),"Posting",function(err,signature) {
					if(err) {
						return callback(err);
					}
					if(typeof signature !== "string") {
						signature = signature && (signature.signature || signature.result);
					}
					if(!signature) {
						return callback("The Hive Keychain did not return a signature for the upload of " + title);
					}
					self.setStatus("Uploading " + title + " (" + Math.round(bytes.length / 1024) + " kB) to " + host + " ...");
					var form = new FormData();
					form.append("file",new File([bytes],filename,{type: type}));
					fetch(host + "/" + config.account + "/" + signature,{method: "POST",body: form}).then(function(response) {
						return response.json().catch(function() {
							throw new Error("The image hoster answered with the status " + response.status);
						});
					}).then(function(result) {
						if(result && result.error) {
							throw new Error("The image hoster rejected the upload: " + (result.error.name || JSON.stringify(result.error)));
						}
						if(!result || !result.url) {
							throw new Error("The image hoster did not return the url of the image");
						}
						self.wiki.addTiddler(new $tw.Tiddler(tiddler,{
							title: title,
							"hive-image-url": result.url,
							"hive-image-cdn-hash": cdnHash
						}));
						// The registry of the hosted copies records the url and
						// the hash of the uploaded copy, so that another device
						// of the wiki restores them from the chain
						self.syncImageRegistry();
						self.setStatus("The image " + title + " is hosted at " + result.url);
						callback(null,{url: result.url,unchanged: false});
					}).catch(function(err) {
						callback("Cannot upload " + title + " to " + host + ": " + err.message);
					});
				});
			});
		});
	};

	/*
Fetch the hosted copy of an image from the image hoster and make it the
source of the tiddler: the data of the hosted copy is stored in the
tiddler as its image, so that a hosted copy that a user has somewhere
else can become the copy of this wiki, and a new on-chain copy or a new
upload can be made from it. The url of the hosted copy is kept, the
hashes of the copies of the tiddler are dropped, so that the next save
transforms and publishes the adopted data anew. The callback is invoked
with (err,result)
*/
	HiveStore.prototype.fetchImage = function(config,title,callback) {
		var self = this,
			tiddler = this.wiki.getTiddler(title);
		if(!tiddler) {
			return callback("There is no tiddler " + title);
		}
		if(!util.isImageTiddler(tiddler)) {
			return callback("The tiddler " + title + " is not an image");
		}
		var registryTiddler = this.wiki.getTiddler(util.IMAGE_REGISTRY_TITLE),
			registryEntry = registryTiddler ? util.getImageRegistryEntries(String(registryTiddler.fields.text || ""))[title] : null,
			url = tiddler.fields[util.IMAGE_URL_FIELD] || tiddler.fields._canonical_uri || (registryEntry && registryEntry.url);
		if(!url) {
			return callback("The image " + title + " has no hosted copy to fetch: upload it first");
		}
		this.setStatus("Fetching the hosted copy of the image " + title + " ...");
		fetch(url).then(function(response) {
			if(!response.ok) {
				throw new Error("the image hoster answered with the status " + response.status);
			}
			return response.blob().then(function(blob) {
				var type = response.headers.get("content-type");
				if(!type || type === "application/octet-stream" || type === "text/html") {
					type = blob.type || tiddler.fields.type;
				}
				return blob.arrayBuffer().then(function(buffer) {
					return {type: type.split(";")[0],bytes: new Uint8Array(buffer)};
				});
			});
		}).then(function(image) {
			var text = util.encodeBase64(image.bytes);
			if(!util.isImageTiddler({fields: {type: image.type}})) {
				throw new Error("the hosted copy is not an image of a supported type (" + image.type + ")");
			}
			self.wiki.addTiddler(new $tw.Tiddler(tiddler,{
				title: title,
				text: text,
				type: image.type
			}));
			self.setStatus("The hosted copy of " + title + " is the source of the image now (" + Math.round(image.bytes.length / 1024) + " kB)");
			callback(null,{bytes: image.bytes.length,type: image.type});
		}).catch(function(err) {
			self.setStatus("Error: cannot fetch the hosted copy of " + title + ": " + err.message);
			callback("Cannot fetch the hosted copy of " + title + " from " + url + ": " + err.message);
		});
	};

	/*
Upload the images of a save whose autoupload setting is enabled and whose
hosted copy is not up to date. The uploads are done one after the other,
each of them asks the Hive Keychain for a signature. The callback is
invoked with (err,uploads)
*/
	HiveStore.prototype.uploadPendingImages = function(config,titles,callback) {
		var self = this,
			defaults = this.getImageDefaults(),
			pending = [];
		titles.forEach(function(title) {
			var tiddler = self.wiki.getTiddler(title);
			if(tiddler && util.isImageTiddler(tiddler)) {
				var settings = util.getImageSettings(tiddler,defaults);
				if(settings.autoupload) {
					pending.push(title);
				}
			}
		});
		var index = 0,
			uploads = [];
		function next() {
			if(index >= pending.length) {
				return callback(null,uploads);
			}
			var title = pending[index++];
			self.uploadImage(config,title,function(err,result) {
				if(err) {
					return callback(err);
				}
				if(!result.unchanged) {
					uploads.push(title);
				}
				next();
			});
		}
		next();
	};

	/*
Return the title of the parent tiddler of the given tiddler, or null when
the tiddler has no parent. The parent is taken from the parent tag of the
tiddler or from its parent field and falls back to the path of the tiddler
title
*/
	HiveStore.prototype.getParentTitle = function(tiddler,entries) {
		var tags = [],
			rawTags = tiddler.fields.tags,
			parentTitle = null,
			i, tag, parts, index, candidate;
		if($tw.utils.isArray(rawTags)) {
			tags = rawTags.slice(0);
		} else if(rawTags) {
			tags = [rawTags];
		}
		for(i = 0; i < tags.length; i++) {
			tag = tags[i];
			if(entries[tag]) {
				parentTitle = tag;
				break;
			}
		}
		if(!parentTitle && tiddler.fields.parent && entries[tiddler.fields.parent]) {
			parentTitle = tiddler.fields.parent;
		}
		if(!parentTitle) {
			parts = String(tiddler.fields.title || "").split("/");
			for(index = 1; index < parts.length; index++) {
				candidate = parts.slice(0,index).join("/");
				if(entries[candidate]) {
					parentTitle = candidate;
				}
			}
		}
		return parentTitle;
	};

	/*
Build the list of operations that have to be broadcast. The owner is the
account that published the root post of the wiki. When the configured
account is not the owner, the changes are not broadcast as replies of the
wiki but as proposals, and the root post and the deletions are left to
the owner. The callback is invoked with (err,operations,mode)
*/
	HiveStore.prototype.buildOperations = function(config,owner,wikiId,wikiTitle,rootPermlink,rootContent,replies,titles,callback) {
		var self = this,
			operations = [],
			existing = {},
			index = {},
			proposed = {},
			// The tags of the posts: the root post names the category of the
			// Hive first, the replies carry the configured tags only
			postTags = this.getPostTags(config,false),
			rootTags = this.getPostTags(config,true),
			// The configured account signs the transactions. When it is
			// not the owner of the wiki, the changes can only be proposed
			propose = Boolean(owner && String(owner).toLowerCase() !== String(config.account).toLowerCase()),
			state = this.getRemoteState() || {},
			published = state.tiddlers || {},
			proposalsRecorded = state.proposals || {},
			// The address of the reader that the bodies name. It is read from
			// the wiki, not from the address of the browser, so that the same
			// wiki publishes the same bodies from any alias
			canonicalBase = this.getCanonicalBase(rootContent),
			overLimit = [];
		(replies || []).forEach(function(reply) {
			existing[reply.permlink] = reply;
			// Record the proposals that the configured account has
			// already broadcast, so that a save does not propose the same
			// content again
			if(reply.author === config.account) {
				var metadata = self.getTw5Metadata(reply);
				if(metadata && metadata.type === "proposal" && metadata.hash && metadata.title) {
					proposed[metadata.hash] = metadata.title;
				}
			}
		});
		// Work out the content of each tiddler
		var entries = {},
			entryList = [];
		titles.forEach(function(title) {
			var tiddler = self.wiki.getTiddler(title);
			if(!tiddler) {
				return;
			}
			var payload = self.getImagePayload(tiddler),
				permlink = util.getTiddlerPermlink(wikiId,title),
				parts = self.splitPayload(payload),
				entry = {title: title,payload: payload,permlink: permlink,parts: parts.length};
			entries[title] = entry;
			entryList.push(entry);
		});
		// The resolvers of the bodies must know the targets of the links
		// and of the embeds of the whole wiki, not only of the tiddlers
		// of this save: a save that publishes a single tiddler would
		// otherwise degrade the embeds of the images and the links that
		// point to the tiddlers that this save does not publish, and a
		// later save would broadcast the tiddler again because its body
		// renders differently
		var resolverEntries = entryList.slice(0),
			inEntryList = {};
		entryList.forEach(function(entry) {
			inEntryList[entry.title] = true;
		});
		if(config.publishFilter) {
			this.getPublishTitles(config).forEach(function(title) {
				if(!inEntryList[title]) {
					resolverEntries.push({title: title,permlink: util.getTiddlerPermlink(wikiId,title)});
				}
			});
		}
		// The operations for the tiddlers themselves
		entryList.forEach(function(entry) {
			var tiddler = self.wiki.getTiddler(entry.title),
				payload = self.getImagePayload(tiddler),
				parts = self.splitPayload(payload);
			if(JSON.stringify({app: util.getAppIdentifier(self.wiki),format: "markdown",tw5: payload}).length > MAX_METADATA_LENGTH) {
				// The metadata of this tiddler would exceed the limit of a Hive post
				if(overLimit.indexOf(entry.title) === -1) {
					overLimit.push(entry.title);
				}
			}
			if(String(payload.text || "").length > util.MAX_BODY_LENGTH) {
				// The body of this tiddler would exceed the limit of a Hive post
				if(overLimit.indexOf(entry.title) === -1) {
					overLimit.push(entry.title);
				}
			}
			parts.forEach(function(part) {
				var permlink = part.parts > 1 ? util.getPartPermlink(entry.permlink,part.part) : entry.permlink,
					existingReply = existing[permlink],
					// The reader url of this tiddler: it is shared by all the parts
					// of the tiddler and carries the tiddler title as the fragment
					canonicalUrl = self.makeCanonicalUrl(config,rootPermlink,entry.title,undefined,canonicalBase),
					// The body is rendered before the metadata, so that its
					// hash can be stored with the metadata: a body that the
					// current version of the app would render differently,
					// for example with the links of the tiddlers resolved to
					// their posts, is broadcast again even when the content
					// of the tiddler is unchanged
					body = util.makeTiddlerBody(part,{
						frontEnd: config.frontEnd,
						canonicalUrl: canonicalUrl,
						linkResolver: self.makeLinkResolver(config,resolverEntries,wikiId),
						imageResolver: self.makeImageResolver(resolverEntries),
						tiddler: tiddler
					});
				part.bh = util.hashString(body);
				var metadata = self.makePostMetadata({canonicalUrl: canonicalUrl,tags: postTags,tw5: part}),
					remoteHash = existingReply ? self.getTw5Metadata(existingReply) : null;
				index[entry.title] = {permlink: entry.permlink,parts: part.parts,hash: part.hash,part: part};
				if(remoteHash) {
					if(self.isReplyUpToDate(part,part.bh,remoteHash)) {
					// Nothing has changed
						return;
					}
				} else {
				// The reply does not exist yet. It may have been published
				// by a previous save that has not been indexed yet
					var record = published[entry.title];
					if(record && record.hashes && record.hashes[part.part] === part.hash) {
						return;
					}
				}
				if(propose) {
				// The configured account is not the owner of the wiki. The
				// change is broadcast as a proposal, which the owner can
				// approve. A proposal is a single reply that carries the
				// whole content of the tiddler, and it is addressed to the
				// reply of the tiddler, or to the root post when the
				// tiddler has no reply yet
					var payloadHash = util.getPayloadHash(payload);
					if(proposed[payloadHash] === entry.title || proposalsRecorded[payloadHash] === entry.title) {
					// This content has been proposed already
						return;
					}
					var proposalPermlink = util.getProposalPermlink(entry.permlink,payloadHash),
						// The reader url of the wiki of the owner, where the
						// proposal would be published
						proposalCanonicalUrl = self.makeCanonicalUrl(config,rootPermlink,entry.title,owner,canonicalBase);
					operations.push({
						type: "comment",
						parent_author: owner,
						parent_permlink: existingReply ? existingReply.permlink : rootPermlink,
						author: config.account,
						permlink: proposalPermlink,
						title: util.makeTitle("Proposal: " + entry.title),
						body: util.makeProposalBody(entry.title,{frontEnd: config.frontEnd,canonicalUrl: proposalCanonicalUrl}),
						json_metadata: JSON.stringify(self.makePostMetadata({canonicalUrl: proposalCanonicalUrl,tags: postTags,tw5: {
							type: "proposal",
							title: entry.title,
							text: String(payload.text || ""),
							fields: payload.fields || {},
							tags: payload.tags || [],
							created: payload.created || "",
							modified: payload.modified || "",
							hash: payloadHash
						}}))
					});
					return;
				}
				var metadataText = JSON.stringify(metadata);
				operations.push({
					type: "comment",
					parent_author: config.account,
					// All the tiddlers are replies to the root post of the wiki, the
					// hierarchy between the tiddlers is carried by the tags of the
					// tiddler that names its parent
					parent_permlink: rootPermlink,
					author: config.account,
					permlink: permlink,
					title: util.makeTitle(entry.title + (part.parts > 1 ? " (" + part.part + "/" + part.parts + ")" : "")),
					body: body,
					json_metadata: metadataText
				});
				if(body.length > util.MAX_BODY_LENGTH || metadataText.length > MAX_METADATA_LENGTH) {
					// The operation would exceed the limits of a Hive post, the
					// tiddler is reported as over the limit
					if(overLimit.indexOf(entry.title) === -1) {
						overLimit.push(entry.title);
					}
				}
			});
		});
		// The operations for the tiddlers that have been deleted or whose
		// copies have fewer parts than before. A non owner cannot delete
		// the tiddlers of a wiki, the owner has to do that
		if(!propose) {
			Object.keys(existing).forEach(function(permlink) {
				var metadata = self.getTw5Metadata(existing[permlink]);
				if(!util.isTiddlerMetadata(metadata)) {
					return;
				}
				if(metadata.deleted) {
				// The reply marks its tiddler as removed already: the removal
				// is broadcast once, and the reply is not broadcast again on
				// every save
					return;
				}
				var entry = index[metadata.title];
				if(entry) {
				// The tiddler is still published. A part beyond the parts
				// that are published now is left over, for example when
				// the copy of an image has been scaled down: it is
				// removed like a deleted tiddler
					if(!(metadata.part && entry.parts && metadata.part > entry.parts)) {
						return;
					}
				}
				operations.push({
					type: "comment",
					parent_author: config.account,
					parent_permlink: rootPermlink,
					author: config.account,
					permlink: permlink,
					title: util.makeTitle(metadata.title + " (removed)"),
					// The chain rejects a comment with an empty body, so the
					// body names the removal, and the wiki itself recognizes
					// the removal by the metadata
					body: util.TOMBSTONE_BODY,
					json_metadata: JSON.stringify(self.makePostMetadata({canonicalUrl: self.makeCanonicalUrl(config,rootPermlink,metadata.title,undefined,canonicalBase),tags: postTags,tw5: {
						type: "tiddler",
						title: metadata.title,
						deleted: true,
						part: metadata.part || 1,
						parts: metadata.parts || 1,
						hash: util.hashString("deleted|" + metadata.title)
					}}))
				});
			});
		}
		// The operation for the root post
		var root = {
			type: "root",
			wikititle: wikiTitle,
			wikiid: wikiId,
			index: []
		};
		entryList.forEach(function(entry) {
			if(entry.title === util.IMAGE_REGISTRY_TITLE) {
			// The registry of the hosted copies of the images is not a
			// tiddler that a reader of the wiki displays: the replies of the
			// root post are loaded completely, so that the registry loads
			// without an entry of the root post, whose hash does not change
			// for it
				return;
			}
			root.index.push({
				title: entry.title,
				permlink: entry.permlink,
				parts: entry.parts,
				url: self.getUrl(config,entry.permlink)
			});
		});
		root.hash = util.getPayloadHash(root.index);
		var remoteRoot = rootContent ? self.getTw5Metadata(rootContent) : null,
			remoteMetadata = rootContent ? self.parseMetadata(rootContent) : null,
			canonicalUrl = self.makeCanonicalUrl(config,rootPermlink,undefined,undefined,canonicalBase),
			appIdentifier = util.getAppIdentifier(this.wiki),
			remoteTags = remoteMetadata && $tw.utils.isArray(remoteMetadata.tags) ? remoteMetadata.tags : [],
			// A root post that was published before the address of the
			// reader, the versioned app or the configured tags were stored
			// is edited once, so that the wiki carries the metadata of the
			// current version on the chain and every device that loads it
			// keeps publishing the same bodies
			rootMetadataChanged = !remoteMetadata ||
				remoteMetadata.app !== appIdentifier ||
				remoteMetadata.format !== "markdown" ||
				JSON.stringify(remoteTags) !== JSON.stringify(rootTags) ||
				(/^[a-z][a-z0-9+.-]*:\/\//i.test(canonicalUrl) && remoteMetadata.canonical_url !== canonicalUrl);
		// A non owner never touches the root post of the wiki: the root
		// post can only be broadcast by the account that owns it
		if(!propose && (!rootContent || !remoteRoot || remoteRoot.hash !== root.hash || rootMetadataChanged)) {
			// The root url carries no uri fragment
			operations.unshift({
				type: "comment",
				parent_author: "",
				parent_permlink: config.category,
				author: config.account,
				permlink: rootPermlink,
				title: util.makeTitle(wikiTitle),
				body: util.makeRootBody(root,{frontEnd: config.frontEnd, appUrl: this.getConfigText("app-url",""), canonicalUrl: canonicalUrl}),
				json_metadata: JSON.stringify(self.makePostMetadata({canonicalUrl: canonicalUrl,tags: rootTags,tw5: root}))
			});
		}
		// Make sure that parents are broadcast before their children
		var ordered = [],
			byTitle = {};
		entryList.forEach(function(entry) {
			byTitle[entry.title] = entry;
		});
		var order = this.orderTitles(entryList.map(function(entry) { return entry.title; }),config);
		// Sort the operations so that the root comes first, followed by the
		// tiddlers in the order of the hierarchy
		var rootOperation = null,
			tiddlerOperations = [];
		operations.forEach(function(operation) {
			if(operation.permlink === rootPermlink && operation.parent_permlink === config.category) {
				rootOperation = operation;
			} else {
				tiddlerOperations.push(operation);
			}
		});
		tiddlerOperations.sort(function(a,b) {
			var aTitle = self.getOperationTitle(a,byTitle),
				bTitle = self.getOperationTitle(b,byTitle),
				aIndex = order.indexOf(aTitle),
				bIndex = order.indexOf(bTitle);
			// The operations of the tiddlers that have been removed come last
			if(aIndex === -1) {
				return bIndex === -1 ? 0 : 1;
			}
			if(bIndex === -1) {
				return -1;
			}
			return aIndex - bIndex;
		});
		ordered = rootOperation ? [rootOperation].concat(tiddlerOperations) : tiddlerOperations;
		self.overLimitTitles = overLimit;
		callback(null,ordered,propose ? "propose" : "publish");
	};

	/*
Return the title of the tiddler that an operation belongs to
*/
	HiveStore.prototype.getOperationTitle = function(operation,byTitle) {
		var permlink = operation.permlink,
			titles = Object.keys(byTitle);
		for(var i = 0; i < titles.length; i++) {
			if(permlink === byTitle[titles[i]].permlink || permlink.indexOf(byTitle[titles[i]].permlink + "-p") === 0) {
				return titles[i];
			}
		}
		return "";
	};

	/*
Return a function that resolves the target of a link to the url of the
corresponding reply
*/
	HiveStore.prototype.makeLinkResolver = function(config,entries,wikiId) {
		var map = {};
		entries.forEach(function(entry) {
			map[entry.title] = this.getUrl(config,entry.permlink);
		},this);
		return function(target) {
			return map[target] || null;
		};
	};

	/*
Return a resolver that names the url of the hosted copy of an image. The
images that are not hosted resolve to null, so that their embeds stay as
they are
*/
	HiveStore.prototype.makeImageResolver = function(entries) {
		var self = this,
			map = {},
			registryTiddler = this.wiki.getTiddler(util.IMAGE_REGISTRY_TITLE),
			registryEntries = registryTiddler ? util.getImageRegistryEntries(String(registryTiddler.fields.text || "")) : {};
		entries.forEach(function(entry) {
			var tiddler = self.wiki.getTiddler(entry.title);
			if(tiddler && tiddler.fields[util.IMAGE_URL_FIELD]) {
				map[entry.title] = tiddler.fields[util.IMAGE_URL_FIELD];
			} else if(registryEntries[entry.title] && registryEntries[entry.title].url) {
			// The url of the hosted copy is known by the registry of the
			// hosted copies, for example when the image was uploaded on
			// another device of the wiki
				map[entry.title] = registryEntries[entry.title].url;
			}
		});
		return function(target) {
			return map[target] || null;
		};
	};

	/*
Return whether the reply on the chain already holds the given part of a
tiddler and the body that this version of the app renders for it. The
content is compared by its hash, and because the dates of a tiddler are
not part of the published content - the reader takes the dates of the
Hive post - the hash is also compared against the dates that the reply on
the chain carries. The body is compared by its own hash, so that a body
that the current version of the app would render differently, for example
with the tiddler links resolved, is broadcast again even when the content
of the tiddler is unchanged. As a last resort the content is compared
structurally with the fields that are not published ignored on both
sides, so that a copy on the chain that was published by an earlier
version of the app, which still carried the settings of an image in the
payload, matches without being broadcast again
*/
	HiveStore.prototype.isReplyUpToDate = function(part,bodyHash,remoteMetadata) {
		if(remoteMetadata.bh !== bodyHash) {
			return false;
		}
		if(remoteMetadata.hash === part.hash) {
			return true;
		}
		var base = {
				title: part.title,
				text: part.text,
				fields: part.fields,
				tags: part.tags,
				part: part.part,
				parts: part.parts
			},
			withDates = {};
		Object.keys(base).forEach(function(key) {
			withDates[key] = base[key];
		});
		withDates.created = remoteMetadata.created || "";
		withDates.modified = remoteMetadata.modified || "";
		if(remoteMetadata.hash === util.getPayloadHash(withDates)) {
			return true;
		}
		return contentIsSame(part,remoteMetadata);
	};

	/*
Wait until the reply interval of the chain has elapsed since the last
comment of the account, so that the next transaction that creates a
comment is accepted. The chain rejects a comment when less than
HIVE_MIN_REPLY_INTERVAL of 3 seconds have passed since the previous one,
which also applies after a save that failed halfway through. The callback
is invoked when it is safe to broadcast
*/
	HiveStore.prototype.waitReplyInterval = function(config,callback) {
		var self = this;
		if(!this.api || !config.account) {
			return callback();
		}
		this.api.getAccounts([config.account],function(err,accounts) {
			var account = (!err && accounts && accounts.length) ? accounts[0] : null,
				text = account ? account.last_post : "",
				// The chain timestamps are utc, without a timezone suffix
				last = text ? Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/.test(text) ? text : text + "Z") : NaN;
			if(isNaN(last)) {
				return callback();
			}
			var remaining = util.MIN_REPLY_INTERVAL - (Date.now() - last);
			if(remaining > 0) {
				self.setStatus("Waiting " + Math.ceil(remaining / 1000) + " second(s) until the chain accepts the next comment...");
				setTimeout(callback,remaining);
			} else {
				callback();
			}
		});
	};

	/*
Broadcast the operations, one transaction per operation: the chain rejects
a transaction that creates more than one comment with the reply interval
assert, so the operations cannot be packed together. Before each
transaction the last comment of the account is checked, so that a save
retried shortly after a failed one does not collide with it
*/
	HiveStore.prototype.broadcastOperations = function(config,operations,rc,callback) {
		var self = this;
		// The resource credits are optional: a caller of an older version
		// passes the callback in the third argument
		if(arguments.length === 3) {
			callback = rc;
			rc = null;
		}
		var index = 0,
			results = [],
			// The cost of a broadcast is estimated either exactly with the
			// price curve of the chain, or from the cost of the previous
			// save in mana per byte, and the readings of the resource
			// credits of this save measure the cost of this one
			state = this.getRemoteState() || {},
			rcPerByte = state.rcPerByte || null,
			rcAvailable = rc ? rc.current : null,
			rcMax = rc ? rc.max : null,
			rcSpent = 0,
			// The exact cost of every transaction according to the price
			// curve of the chain, when its data is readable
			opCosts = null,
			totalCost = null;
		function stop() {
			var projected,
				projectedTotal;
			if(opCosts && rcAvailable !== null) {
			// The exact projection: the sum of the costs of the
			// transactions of this save
				projectedTotal = totalCost;
				projected = 0n;
				for(var i = 0; i <= index; i++) {
					projected += opCosts[i];
				}
				projected = Number(projected);
			} else if(rcPerByte && rcAvailable !== null) {
				projected = rcPerByte * (rcSpent + util.getOperationSize(operations[index]));
				projectedTotal = rcPerByte * operations.reduce(function(sum,op) { return sum + util.getOperationSize(op); },0);
			} else {
				return false;
			}
			if(projected <= rcAvailable * 0.95) {
				return false;
			}
			callback("Not enough Hive Power (resource credits): " + index + " transaction(s) of this save are broadcast already, but broadcasting all " + operations.length + " is projected to cost about " + Math.round(100 * Number(projectedTotal) / rcAvailable) + "% of the credits that are available now, and only " + Math.round(100 * rcAvailable / (rcMax || rcAvailable)) + "% of them are left. The save was stopped before the chain could reject it for lack of Hive Power. The parts that are broadcast already are kept on the chain and are not broadcast again: reduce the sizes, for example scale the copies of the images down in the image manager, or wait for the credits to regenerate, and save again.");
			return true;
		}
		function next() {
			if(index >= operations.length) {
				return callback(null,results);
			}
			var operation = operations[index],
				size = util.getOperationSize(operation);
			if(size > util.MAX_TRANSACTION_LENGTH) {
				return callback("The operation " + operation.permlink + " is " + size + " characters long and does not fit into a Hive transaction");
			}
			if(stop()) {
				return;
			}
			self.waitReplyInterval(config,function() {
				index++;
				self.setStatus("Broadcasting transaction " + index + " of " + operations.length + "...");
				self.keychain.broadcast(config.account,[operation],"Posting",function(err,result) {
					if(err) {
						return callback(err);
					}
					results.push(result);
					rcSpent += size;
					// Wait for the reply interval of the chain before the
					// next transaction, and finish immediately after the
					// last one
					if(index < operations.length) {
						setTimeout(next,util.MIN_REPLY_INTERVAL);
					} else {
						next();
					}
				});
			});
		}
		// The exact cost of the transactions is estimated from the live
		// data of the chain before anything is broadcast; the credits of
		// an older save are not needed for it. The measured cost of the
		// last save remains as the fallback
		this.estimateRcCost(config,operations,function(err,estimate) {
			if(estimate) {
				opCosts = estimate.perOperation;
				totalCost = estimate.total;
			}
			if(rcAvailable === null) {
			// The credits of this save are not known yet: read them, so
			// that the projection can compare the cost with what is left
				self.getRcStatus(config,function(err,credit) {
					if(!err && credit) {
						rcAvailable = credit.current;
						rcMax = credit.max;
					}
					next();
				});
			} else {
				next();
			}
		});
	};

	/*
Approve the proposals and the comments of other accounts: broadcast the
official replies that hold the approved content of the tiddlers, so that
the proposals become part of the wiki. Only the owner of the wiki can
approve, because the official replies are broadcast under the account that
signs the transactions. The replies that are approved are given as
replies, and the replies of the wiki as existing, so that replies whose
content is already broadcast are not broadcast again. The callback is
invoked with (err,result)
*/
	HiveStore.prototype.approve = function(replies,existing,callback) {
		var self = this,
			config = this.getConfig(),
			operations = [],
			remote = this.getRemoteState() || {},
			wikiId = remote.wikiid || this.getWikiId(),
			rootPermlink = remote.permlink || util.getRootPermlink(wikiId,this.getWikiTitle()),
			existingByPermlink = {};
		callback = callback || function() {};
		if(!config.account) {
			return callback("No Hive account name has been configured. Please enter your Hive account name in the control panel.");
		}
		if(remote.author && String(remote.author).toLowerCase() !== String(config.account).toLowerCase()) {
			return callback("Only the owner @" + remote.author + " of the wiki can approve the proposals");
		}
		if(!this.keychain) {
			return callback("The Hive Keychain browser extension is not available");
		}
		(existing || []).forEach(function(reply) {
			existingByPermlink[reply.permlink] = reply;
		});
		// The proposals that are approved are marked as accepted in the
		// record of the proposals, whether or not a reply was broadcast:
		// the content of an approved proposal can be on the chain
		// already, and then the approval only records the decision
		var markAccepted = function() {
			(replies || []).forEach(function(reply) {
				var metadata = self.getTw5Metadata(reply);
				if(metadata && metadata.type === "proposal") {
					self.setProposalRecord(reply.permlink,{status: "accepted",updated: $tw.utils.stringifyDate(new Date())});
				}
			});
			self.updateProposalList();
		};
		// The official replies are rendered with the links of the whole
		// published wiki, so that their bodies match the bodies that a
		// save of the owner renders and are not broadcast again
		var publishEntries = this.getPublishTitles(config).map(function(title) {
			return {title: title,permlink: util.getTiddlerPermlink(wikiId,title)};
		});
		(replies || []).forEach(function(reply) {
			var metadata = self.getTw5Metadata(reply);
			if(!metadata || (metadata.type !== "proposal" && metadata.type !== "comment")) {
				return;
			}
			// The content of the official tiddler is authored in tiddlywiki
			// syntax, the markdown of the hive reply is converted into it
			var text = util.isMarkdown(metadata.text) ? util.markdownToTiddlyWiki(metadata.text) : (metadata.text || ""),
				tiddlerPermlink = util.getTiddlerPermlink(wikiId,metadata.title),
				// The official replies hold exactly the content that a save
				// of the owner would broadcast, so that a save after the
				// approval does not broadcast the approved tiddlers again
				parts = self.splitPayload({
					title: metadata.title,
					text: text,
					fields: metadata.fields || {},
					tags: metadata.tags || [],
					created: util.toTiddlerDate(metadata.created),
					modified: util.toTiddlerDate(metadata.modified)
				});
			parts.forEach(function(part) {
				var permlink = part.parts > 1 ? util.getPartPermlink(tiddlerPermlink,part.part) : tiddlerPermlink,
					existingReply = existingByPermlink[permlink],
					canonicalUrl = self.makeCanonicalUrl(config,rootPermlink,part.title),
					// A tiddler that does not have a reply on the chain yet
					// is created as the answer of the proposal, so that the
					// reply shows who proposed it. A reply that exists is
					// edited in place, and an edit has to keep the parent of
					// the reply
					parentAuthor = existingReply ? (existingReply.parent_author || config.account) : reply.author,
					parentPermlink = existingReply ? (existingReply.parent_permlink || rootPermlink) : reply.permlink,
					body = util.makeTiddlerBody(part,{
						frontEnd: config.frontEnd,
						canonicalUrl: canonicalUrl,
						linkResolver: self.makeLinkResolver(config,publishEntries,wikiId),
						imageResolver: self.makeImageResolver(publishEntries)
					});
				part.bh = util.hashString(body);
				// The permlink of the proposal is kept in the metadata of
				// the official reply, so that the proposal is recognized as
				// accepted when the wiki is loaded
				part.approved = reply.permlink;
				if(existingReply) {
					var remoteMetadata = self.getTw5Metadata(existingReply);
					if(remoteMetadata && self.isReplyUpToDate(part,part.bh,remoteMetadata)) {
					// The approved content is broadcast already
						return;
					}
				}
				operations.push({
					type: "comment",
					parent_author: parentAuthor,
					parent_permlink: parentPermlink,
					author: config.account,
					permlink: permlink,
					title: util.makeTitle(part.title + (part.parts > 1 ? " (" + part.part + "/" + part.parts + ")" : "")),
					body: body,
					json_metadata: JSON.stringify(self.makePostMetadata({canonicalUrl: canonicalUrl,tags: self.getPostTags(config,false),tw5: part}))
				});
			});
		});
		if(!operations.length) {
		// The approved content is on the chain already: the proposals
		// are accepted even though nothing was broadcast
			markAccepted();
			return callback(null,{permlink: rootPermlink,operations: 0,results: []});
		}
		this.broadcastOperations(config,operations,function(err,results) {
			if(err) {
				return callback(err);
			}
			// Add the approved content to the wiki and record it as
			// published, so that a save that is retried before the chain
			// has indexed the approval does not broadcast it again
			var state = self.getRemoteState() || {};
			state.wikiid = state.wikiid || wikiId;
			state.permlink = state.permlink || rootPermlink;
			state.tiddlers = state.tiddlers || {};
			operations.forEach(function(operation) {
				var metadata = self.getTw5Metadata(operation),
					title = metadata.title;
				if(!util.isTiddlerMetadata(metadata)) {
					return;
				}
				self.wiki.addTiddler(util.payloadToTiddler({
					title: title,
					text: metadata.text,
					fields: metadata.fields,
					tags: metadata.tags,
					created: util.toTiddlerDate(metadata.created),
					modified: util.toTiddlerDate(metadata.modified)
				}));
				var record = state.tiddlers[title];
				if(!record) {
					record = state.tiddlers[title] = {permlink: util.getTiddlerPermlink(wikiId,title),hashes: {}};
				}
				record.hashes[metadata.part || 1] = metadata.hash;
			});
			// The approved proposals are marked as accepted, also the
			// ones whose official replies were broadcast already
			markAccepted();
			self.setRemoteState(state);
			self.setStatus("Approved " + operations.length + " reply(ies) as the owner of the wiki");
			callback(null,{permlink: rootPermlink,operations: operations.length,results: results});
		});
	};

	/*
Approve the pending proposals of the wiki that has been loaded last: read
the replies of its root post and approve the proposals and the comments
of the other accounts, keeping the latest proposal of a tiddler when
several accounts have proposed a change to the same tiddler. The callback
is invoked with (err,result)
*/
	HiveStore.prototype.approvePending = function(callback) {
		var self = this,
			config = this.getConfig(),
			remote = this.getRemoteState() || {},
			author = remote.author || config.account,
			permlink = remote.permlink;
		callback = callback || function() {};
		if(!config.account) {
			return callback("No Hive account name has been configured. Please enter your Hive account name in the control panel.");
		}
		if(remote.author && String(remote.author).toLowerCase() !== String(config.account).toLowerCase()) {
			return callback("Only the owner @" + remote.author + " of the wiki can approve the proposals");
		}
		if(!permlink) {
			return callback("There is no Hive wiki to approve. Please load a wiki first.");
		}
		this.setStatus("Reading the replies of the post " + permlink + "...");
		this.getAllReplies(author,permlink,function(err,replies) {
			if(err) {
				self.setStatus("");
				return callback(err);
			}
			replies = replies || [];
			// The replies that can be approved are the proposals and the
			// comments of the other accounts
			var pending = replies.filter(function(reply) {
				if(String(reply.author).toLowerCase() === String(config.account).toLowerCase()) {
					return false;
				}
				var metadata = self.getTw5Metadata(reply);
				return Boolean(metadata && (metadata.type === "proposal" || metadata.type === "comment"));
			});
			if(!pending.length) {
				self.setStatus("There are no proposals to approve");
				return callback(null,{operations: 0,pending: 0});
			}
			// Sync the record of the proposals, so that the approved
			// proposals are known in it
			self.syncProposals(replies);
			// When several replies propose a change to the same tiddler,
			// only the latest proposal is approved, because every approval
			// replaces the content of the tiddler
			var latest = {};
			pending.forEach(function(reply) {
				var metadata = self.getTw5Metadata(reply),
					existing = latest[metadata.title];
				if(!existing || String(reply.created || "") >= String(existing.created || "")) {
					latest[metadata.title] = reply;
				}
			});
			var selected = Object.keys(latest).map(function(title) {
				return latest[title];
			});
			self.approve(selected,replies,function(err,result) {
				if(err) {
					self.setStatus("");
					return callback(err);
				}
				if(result.operations === 0) {
					self.setStatus("The proposals are broadcast already, there is nothing to approve");
				}
				result.pending = selected.length;
				callback(null,result);
			});
		});
	};

	/*
Approve a single proposal by its permlink: read the replies of the wiki
that has been loaded last and approve the proposal. The callback is
invoked with (err,result)
*/
	HiveStore.prototype.approveProposal = function(permlink,callback) {
		var self = this,
			config = this.getConfig(),
			remote = this.getRemoteState() || {},
			author = remote.author || config.account,
			rootPermlink = remote.permlink;
		callback = callback || function() {};
		if(!config.account) {
			return callback("No Hive account name has been configured. Please enter your Hive account name in the control panel.");
		}
		if(remote.author && String(remote.author).toLowerCase() !== String(config.account).toLowerCase()) {
			return callback("Only the owner @" + remote.author + " of the wiki can approve the proposals");
		}
		if(!rootPermlink) {
			return callback("There is no Hive wiki to approve. Please load a wiki first.");
		}
		this.setStatus("Reading the replies of the post " + rootPermlink + "...");
		this.getAllReplies(author,rootPermlink,function(err,replies) {
			if(err) {
				self.setStatus("");
				return callback(err);
			}
			replies = replies || [];
			var proposal = null;
			replies.forEach(function(reply) {
				if(reply.permlink === permlink) {
					proposal = reply;
				}
			});
			if(!proposal) {
				self.setStatus("");
				return callback("Could not find the proposal " + permlink + " in the replies of the wiki. Please load the wiki first.");
			}
			// Sync the record of the proposals, so that the approved
			// proposal is known in it
			self.syncProposals(replies);
			self.approve([proposal],replies,function(err,result) {
				if(err) {
					self.setStatus("");
					return callback(err);
				}
				if(result.operations === 0) {
					self.setStatus("The proposal is broadcast already, there is nothing to approve");
				}
				callback(null,result);
			});
		});
	};

	/*
Return the record of the proposals of the wiki, which is kept in a tiddler
of the wiki so that the curation of the owner survives a reload
*/
	HiveStore.prototype.getProposalsRegistry = function() {
		var text = this.wiki.getTiddlerText(PROPOSALS_TIDDLER),
			registry = null;
		if(text) {
			try {
				registry = JSON.parse(text);
			} catch(e) {
				registry = null;
			}
		}
		if(!registry || !registry.proposals) {
			registry = {proposals: {}};
		}
		return registry;
	};

	HiveStore.prototype.setProposalsRegistry = function(registry) {
		this.wiki.addTiddler(new $tw.Tiddler({title: PROPOSALS_TIDDLER,type: "application/json",text: JSON.stringify(registry,null,2)}));
	};

	/*
Record a change of the status of a proposal. The statuses are
outstanding, accepted, merged and rejected
*/
	HiveStore.prototype.setProposalRecord = function(permlink,patch) {
		var registry = this.getProposalsRegistry(),
			entry = registry.proposals[permlink];
		if(!entry) {
			entry = registry.proposals[permlink] = {status: "outstanding",updated: ""};
		}
		Object.keys(patch).forEach(function(key) {
			entry[key] = patch[key];
		});
		this.setProposalsRegistry(registry);
	};

	/*
Sync the record of the proposals with the replies of the wiki: proposals
that are not in the record yet are added as outstanding, the statuses that
are broadcast on the chain as replies of the proposals are applied, and a
proposal whose approval is kept in the metadata of an official reply is
marked as accepted. The statuses that the owner decided locally are kept
when the chain does not hold a decision about the proposal
*/
	HiveStore.prototype.syncProposals = function(replies) {
		var self = this,
			registry = this.getProposalsRegistry(),
			chainStatus = {},
			accepted = {},
			proposals = {};
		(replies || []).forEach(function(reply) {
			var metadata = self.getTw5Metadata(reply);
			if(!metadata) {
				return;
			}
			if(metadata.type === "proposal") {
				proposals[reply.permlink] = {
					title: metadata.title,
					author: reply.author || "",
					created: reply.created || "",
					hash: metadata.hash || ""
				};
			} else if(metadata.type === "proposal-status" && metadata.proposal) {
				var existing = chainStatus[metadata.proposal];
				if(!existing || String(reply.created || "") >= String(existing.created || "")) {
					chainStatus[metadata.proposal] = {status: metadata.status,created: reply.created || ""};
				}
			} else if(util.isTiddlerMetadata(metadata) && metadata.approved) {
				accepted[metadata.approved] = true;
			}
		});
		Object.keys(proposals).forEach(function(permlink) {
			var proposal = proposals[permlink],
				entry = registry.proposals[permlink];
			if(!entry) {
				entry = registry.proposals[permlink] = {status: "outstanding",updated: ""};
			}
			entry.title = proposal.title;
			entry.author = proposal.author;
			entry.created = proposal.created;
			entry.hash = proposal.hash;
			if(chainStatus[permlink] && (chainStatus[permlink].status === "rejected" || chainStatus[permlink].status === "merged")) {
			// A decision that is broadcast on the chain is authoritative
				entry.status = chainStatus[permlink].status;
				entry.updated = chainStatus[permlink].created;
			} else if(accepted[permlink] && (!entry.status || entry.status === "outstanding")) {
				entry.status = "accepted";
				entry.updated = entry.updated || proposal.created;
			}
		});
		this.setProposalsRegistry(registry);
		this.updateProposalList();
	};

	/*
Regenerate the listing of the proposals from the record of the proposals.
The listing is a tiddler of the wiki that the owner can open, and it is
transcluded in the control panel. It carries a decision button for every
outstanding proposal
*/
	HiveStore.prototype.updateProposalList = function() {
		var registry = this.getProposalsRegistry(),
			remote = this.getRemoteState() || {},
			permlinks = Object.keys(registry.proposals),
			lines = [];
		// The listing was first called "Hive proposals", which is the
		// name of a draw from the Decentralized Hive Fund: remove the
		// tiddler of the old name
		this.wiki.deleteTiddler(LEGACY_PROPOSAL_LIST_TIDDLER);
		permlinks.sort(function(a,b) {
			var entryA = registry.proposals[a],
				entryB = registry.proposals[b];
			return String(entryA.title).localeCompare(String(entryB.title)) || String(entryA.created).localeCompare(String(entryB.created));
		});
		lines.push("The proposals that other Hive accounts have broadcast as replies to the wiki of @" + (remote.author || "(unknown)") + ". The status of a proposal is kept in the [[" + PROPOSALS_TIDDLER + "]] tiddler, and the decisions of the owner are broadcast to the Hive as replies of the proposals. A proposal that is ''accepted'' is published to the chain by an approval, a proposal that is ''merged'' was incorporated into the wiki by the owner, and a proposal that is ''rejected'' was purposely left out.");
		lines.push("");
		if(!permlinks.length) {
			lines.push("There are no proposals.");
		} else {
			lines.push("|!Tiddler |!Proposer |!Proposed |!Status |!Decision |");
			permlinks.forEach(function(permlink) {
				var entry = registry.proposals[permlink],
					created = String(entry.created || "").replace("T"," ").substring(0,16),
					decision = "";
				if(entry.status === "outstanding") {
					decision = "<$button><$action-hiveapprove proposal=\"" + permlink + "\"/>Approve</$button> <$button><$action-hiveproposal permlink=\"" + permlink + "\" status=\"rejected\"/>Reject</$button> <$button><$action-hiveproposal permlink=\"" + permlink + "\" status=\"merged\"/>Merge</$button>";
				}
				lines.push("|[[" + entry.title + " (proposal by " + entry.author + ")]] |" + (entry.author || "") + " |" + created + " |" + (entry.status || "outstanding") + " |" + decision + " |");
			});
		}
		this.wiki.addTiddler(new $tw.Tiddler({title: PROPOSAL_LIST_TIDDLER,text: lines.join("\n")}));
	};

	/*
Return the resource credits of the configured account. The callback is
invoked with (err,credits) where the credits hold the current mana, the
maximum mana and the share of the mana that is available
*/
	HiveStore.prototype.getRcStatus = function(config,callback) {
		config = config || this.getConfig();
		if(!config.account) {
			return callback("No Hive account name has been configured");
		}
		if(!this.api || !this.api.getRcAccounts) {
			return callback("The Hive api is not available");
		}
		this.api.getRcAccounts([config.account],function(err,credits) {
			if(err) {
				return callback(err);
			}
			var credit = credits[config.account];
			if(!credit) {
				return callback("The Hive does not report the resource credits of the account " + config.account);
			}
			credit.percent = credit.max > 0 ? Math.round(100 * credit.current / credit.max) : 0;
			callback(null,credit);
		});
	};

	/*
Compute the cost of a resource count with the price curve of the chain.
The count is the number of units of the resource, the pool level is what
is left of the resource pool, and rcRegen is the mana that the chain
regenerates per block. All the numbers are BigInt, because the
intermediate products exceed the range of a javascript number
	*/
	var computeCurveCost = function(rcRegen,curve,poolLevel,count) {
		if(count <= 0n) {
			return 0n;
		}
		var num = rcRegen * BigInt(curve.coeff_a);
		num >>= BigInt(curve.shift);
		num += 1n;
		num *= count;
		var denom = BigInt(curve.coeff_b) + (poolLevel > 0n ? poolLevel : 0n);
		return num / denom + 1n;
	};

	/*
Count the resources that a single transaction with the given comment
operation consumes, with the algorithm of the chain itself: the bytes of
the serialized transaction for the history, the state bytes of the
comment and the execution time of the operation and the signature. The
keys of the returned object are the names of the resources, the values
are the raw counts before the resource unit is applied
	*/
	var countOperationResources = function(operation,sizeInfo,execInfo) {
		var counts = {};
		// The transaction costs its serialized size as history bytes, and
		// one hour of the expiration as transaction state. The Keychain
		// broadcasts with an expiration of one hour and one signature
		counts.resource_history_bytes = util.getOperationSize(operation);
		counts.resource_state_bytes = BigInt(sizeInfo.transaction_base_size);
		counts.resource_execution_time = BigInt(execInfo.transaction_time) + BigInt(execInfo.verify_authority_time);
		if(operation.type === "comment") {
			counts.resource_state_bytes += BigInt(sizeInfo.comment_base_size)
				+ BigInt(sizeInfo.comment_permlink_char_size) * BigInt(operation.permlink.length);
			counts.resource_execution_time += BigInt(execInfo.comment_time);
		} else {
		// Only comment operations are broadcast by the plugin; an unknown
		// operation is charged as a custom json, which is of the same
		// order of magnitude
			counts.resource_execution_time += BigInt(execInfo.custom_json_time || 0);
		}
		counts.resource_new_accounts = 0;
		counts.resource_market_bytes = 0;
		return counts;
	};

	/*
Estimate the cost of the given operations in resource credits with the
live data of the chain: the resource parameters, the levels of the
resource pools and the total vesting shares, and the price curve
algorithm of hived itself. This works on a wiki that has never saved,
because nothing of the wiki is needed, only the chain data. The callback
is invoked with (err,estimate) where estimate is null when the data of
the chain is not readable, and otherwise holds a BigInt cost per
operation and the BigInt total cost of the save
	*/
	HiveStore.prototype.estimateRcCost = function(config,operations,callback) {
		var api = this.api;
		if(!api || !api.getRcParams || !api.getRcPool || !api.getTotalVestingShares || typeof BigInt === "undefined") {
			return callback(null,null);
		}
		var finish = function(params,pool,tvs) {
			if(!params || !pool || !tvs) {
				return callback(null,null);
			}
			var sizeInfo = params.size_info && params.size_info.resource_state_bytes,
				execInfo = params.size_info && params.size_info.resource_execution_time;
			if(!sizeInfo || !execInfo || !sizeInfo.comment_base_size || !sizeInfo.transaction_base_size) {
			// A resource_params that does not hold the modern size info
			// cannot be counted
				return callback(null,null);
			}
			var rcRegen = tvs / 144000n;
			if(rcRegen <= 0n) {
				return callback(null,null);
			}
			try {
				var perOperation = [],
					total = 0n;
				operations.forEach(function(operation) {
					var counts = countOperationResources(operation,sizeInfo,execInfo),
						cost = 0n;
					params.resource_names.forEach(function(name) {
						var resourceParams = params.resource_params[name];
						if(!resourceParams || !resourceParams.price_curve_params) {
							throw new Error("no price curve of " + name);
						}
						var unit = BigInt(resourceParams.resource_dynamics_params.resource_unit),
							poolLevel = BigInt((pool[name] && pool[name].pool) || 0);
						cost += computeCurveCost(rcRegen,resourceParams.price_curve_params,poolLevel,BigInt(counts[name] || 0) * unit);
					});
					perOperation.push(cost);
					total += cost;
				});
				callback(null,{perOperation: perOperation,total: total});
			} catch(e) {
				callback(null,null);
			}
		};
		var params = null,
			pool = null,
			tvs = null,
			err = null;
		var done = function() {
			if(err) {
				return callback(null,null);
			}
			if(params !== null && pool !== null && tvs !== null) {
				finish(params,pool,tvs);
			}
		};
		api.getRcParams(function(e,result) {
			err = err || e;
			params = e ? null : result;
			done();
		});
		api.getRcPool(function(e,result) {
			err = err || e;
			pool = e ? null : result;
			done();
		});
		api.getTotalVestingShares(function(e,result) {
			err = err || e;
			tvs = e ? null : result;
			done();
		});
	};

	/*
Estimate the share of the available Hive Power that the given operations
cost. The share is computed from the live data of the chain when it is
readable, which works on a wiki that has never saved with this app, and
otherwise from the measurement of the cost of the last save. The callback
is invoked with (err,share) where share is null when no estimate is
possible, and otherwise holds the percent of the available credits, the
cost, the credits and their source: "curve" for the live estimate and
"measured" for the last save
	*/
	HiveStore.prototype.getRcShare = function(config,operations,callback) {
		var self = this;
		config = config || this.getConfig();
		this.getRcStatus(config,function(err,credit) {
			if(err || !credit || !credit.current) {
				credit = null;
			}
			self.estimateRcCost(config,operations,function(err,estimate) {
				if(estimate && credit) {
					var cost = Number(estimate.total),
						percent = Math.round(100 * cost / credit.current);
					return callback(null,{
						source: "curve",
						cost: cost,
						bytes: util.getBatchSize(operations),
						current: credit.current,
						max: credit.max,
						percent: percent,
						tooMuch: Number(estimate.total) > credit.current * 0.95
					});
				}
				// The fallback: the measurement of the last save, which is
				// only known when this app has broadcast before
				var state = self.getRemoteState() || {};
				if(state.rcPerByte && state.rc && state.rc.current) {
					var bytes = util.getBatchSize(operations),
						measuredPercent = Math.round(100 * state.rcPerByte * bytes / state.rc.current);
					return callback(null,{
						source: "measured",
						cost: state.rcPerByte * bytes,
						bytes: bytes,
						current: state.rc.current,
						max: state.rc.max,
						percent: measuredPercent,
						tooMuch: measuredPercent >= 95
					});
				}
				callback(null,null);
			});
		});
	};

	/*
Broadcast the decision of the owner about a proposal, which is rejected or
merged. The decision is broadcast as a reply of the proposal, so that it
is kept on the chain and is visible to every device that loads the wiki,
and it is recorded in the record of the proposals. Only the owner of the
wiki can decide about proposals. The callback is invoked with (err,result)
*/
	HiveStore.prototype.setProposalStatus = function(permlink,status,callback) {
		var self = this,
			config = this.getConfig(),
			remote = this.getRemoteState() || {};
		callback = callback || function() {};
		if(status !== "rejected" && status !== "merged") {
			return callback("The status of a proposal has to be rejected or merged");
		}
		if(!config.account) {
			return callback("No Hive account name has been configured. Please enter your Hive account name in the control panel.");
		}
		if(remote.author && String(remote.author).toLowerCase() !== String(config.account).toLowerCase()) {
			return callback("Only the owner @" + remote.author + " of the wiki can decide about the proposals");
		}
		if(!this.keychain) {
			return callback("The Hive Keychain browser extension is not available");
		}
		var entry = this.getProposalsRegistry().proposals[permlink];
		if(!entry) {
			return callback("The proposal is not in the record of the proposals. Please load the wiki first.");
		}
		var operation = {
			type: "comment",
			parent_author: entry.author || remote.author || config.account,
			parent_permlink: permlink,
			author: config.account,
			permlink: permlink + "-status",
			title: util.makeTitle("Status: " + entry.title),
			body: "> **Note:** The proposal to change the tiddler **" + entry.title + "** was " + status + " by the owner of the wiki (@" + config.account + ").",
			json_metadata: JSON.stringify(this.makePostMetadata({tw5: {
				type: "proposal-status",
				status: status,
				title: entry.title,
				proposal: permlink,
				author: entry.author || "",
				hash: entry.hash || ""
			}}))
		};
		this.setStatus("Broadcasting the decision about the proposal to the tiddler " + entry.title + "...");
		this.broadcastOperations(config,[operation],function(err,results) {
			if(err) {
				self.setStatus("");
				return callback(err);
			}
			self.setProposalRecord(permlink,{status: status,updated: $tw.utils.stringifyDate(new Date())});
			self.updateProposalList();
			self.setStatus("The proposal to change the tiddler " + entry.title + " was " + status);
			callback(null,{operations: 1,results: results,status: status,proposal: permlink});
		});
	};

	/*
Pin the root post of a wiki that does not exist yet. The wiki id is
regenerated, because a permlink of an account can only be used once on the
chain, and the requested address is recorded as the root post, so that the
next save publishes the root post there instead of at a permlink derived
from the wiki id and the title
*/
	/*
Remove the marker that says that a wiki exists only in the Indexed database.
It is removed once the root post has actually been read from the chain, so
that a later reload takes the content from the chain again
*/
	HiveStore.prototype.clearLocalWikiFlag = function() {
		this.wiki.deleteTiddler(util.LOCAL_WIKI_TITLE);
		if($tw.hiveStorage && typeof $tw.hiveStorage.saveTiddlerToIndexedDB === "function") {
			$tw.hiveStorage.saveTiddlerToIndexedDB(util.LOCAL_WIKI_TITLE,function() {});
		}
	};

	HiveStore.prototype.adoptRoot = function(author,permlink) {
		var config = this.getConfig(),
			wikiId = util.generateId();
		author = String(author || "").replace(/^@/,"").toLowerCase();
		permlink = String(permlink || "");
		this.wiki.deleteTiddler(PROPOSALS_TIDDLER);
		this.wiki.deleteTiddler(PROPOSAL_LIST_TIDDLER);
		this.wiki.deleteTiddler(LEGACY_PROPOSAL_LIST_TIDDLER);
		this.wiki.addTiddler(new $tw.Tiddler({title: CONFIG_PREFIX + "wiki-id",text: wikiId}));
		this.wiki.addTiddler(new $tw.Tiddler({title: CONFIG_PREFIX + "permalink",text: "@" + author + "/" + permlink}));
		// Mark the wiki as local, so that the Indexed database keeps its
		// content and a reload continues the work that was started here
		this.wiki.addTiddler(new $tw.Tiddler({title: util.LOCAL_WIKI_TITLE,text: "yes"}));
		if($tw.hiveStorage && typeof $tw.hiveStorage.saveTiddlerToIndexedDB === "function") {
			$tw.hiveStorage.saveTiddlerToIndexedDB(util.LOCAL_WIKI_TITLE,function() {});
		}
		this.setRemoteState({
			author: author,
			wikiid: wikiId,
			permlink: permlink,
			url: this.getUrl(config,permlink,author),
			// The configured canonical url, or the address that the wiki
			// was opened at, is remembered, so that the bodies name it
			// after the first save
			canonicalUrl: config.canonicalUrl || this.getRootAddress(config,author,permlink) || "",
			saved: "",
			tiddlers: {},
			proposals: {}
		});
		return {author: author,permlink: permlink,wikiid: wikiId};
	};

	/*
Remove the tiddlers of the wiki that is loaded, so that loading another
wiki from the control panel replaces it instead of merging the two. The
configuration, the plugin tiddlers and the state of the app are kept: only
the content tiddlers of the previous wiki are removed, together with the
story of that wiki. The record of the proposals is kept when the same wiki
is loaded again, because the decisions of the owner are not all on the chain
*/
	HiveStore.prototype.clearLoadedWiki = function(preserveProposals) {
		var self = this;
		this.wiki.allTitles().forEach(function(title) {
			if(title.indexOf("$:/") === 0) {
				return;
			}
			self.wiki.deleteTiddler(title);
		});
		this.wiki.deleteTiddler("$:/StoryList");
		this.wiki.deleteTiddler("$:/DefaultTiddlers");
		this.wiki.deleteTiddler("$:/HistoryList");
		if(!preserveProposals) {
			this.wiki.deleteTiddler(PROPOSALS_TIDDLER);
			this.wiki.deleteTiddler(PROPOSAL_LIST_TIDDLER);
			this.wiki.deleteTiddler(LEGACY_PROPOSAL_LIST_TIDDLER);
		}
	};

	/*
Open the home tiddler of a wiki that has just replaced another one: the
Home tiddler when the wiki has one, otherwise the first tiddler of the
index of the root post, otherwise the first tiddler of the wiki
*/
	HiveStore.prototype.openLoadedWiki = function(index) {
		var self = this,
			open = null;
		if(this.wiki.getTiddler("Home")) {
			open = ["Home"];
		}
		if(!open) {
			(index || []).forEach(function(entry) {
				if(!open && entry && entry.title && self.wiki.getTiddler(entry.title)) {
					open = [entry.title];
				}
			});
		}
		if(!open) {
			this.wiki.allTitles().forEach(function(title) {
				if(!open && title.indexOf("$:/") !== 0) {
					open = [title];
				}
			});
		}
		open = open || [];
		this.wiki.addTiddler({title: "$:/DefaultTiddlers",text: $tw.utils.stringifyList(open)});
		this.wiki.addTiddler({title: "$:/StoryList",list: open});
		return open;
	};

	/*
Split an address into its origin, path and query. The browser URL api is
not used, because the plugin also runs where it is not available
*/
	function parseAddress(href) {
		var match = /^((?:[a-z][a-z0-9+.-]*:)?\/\/[^/?#]*)([^?#]*)(\?[^#]*)?/i.exec(String(href || ""));
		if(!match) {
			return null;
		}
		return {
			origin: match[1],
			pathname: match[2] || "/",
			search: match[3] || ""
		};
	}

	/*
Remove the "." and ".." segments of a path
*/
	function normalizePath(path) {
		var leading = path.charAt(0) === "/",
			parts = path.split("/"),
			result = [];
		parts.forEach(function(part) {
			if(part === "." || part === "") {
				return;
			}
			if(part === "..") {
				result.pop();
				return;
			}
			result.push(part);
		});
		return (leading ? "/" : "") + result.join("/") + (path.charAt(path.length - 1) === "/" ? "/" : "");
	}

	/*
Resolve an app url that may be relative against the address of the app
*/
	function resolveAddress(appUrl,base) {
		if(/^[a-z][a-z0-9+.-]*:\/\//i.test(appUrl)) {
			return appUrl;
		}
		var origin = "",
			path = "",
			match = /^((?:[a-z][a-z0-9+.-]*:)?\/\/[^/?#]*)([^?#]*)/i.exec(String(base || ""));
		if(match) {
			origin = match[1];
			path = match[2] || "/";
		}
		if(appUrl.indexOf("//") === 0) {
			// A protocol relative url takes the scheme of the app
			var scheme = /^([a-z][a-z0-9+.-]*:)/i.exec(origin);
			return (scheme ? scheme[1] : "") + appUrl;
		}
		if(appUrl.charAt(0) === "/") {
			return origin + normalizePath(appUrl);
		}
		return origin + normalizePath(path.replace(/[^/]*$/,"") + appUrl);
	}

	/*
Return the address of the reader of a root post. An app that is served
in a rooted mode keeps its prefix and replaces the root segments of the
path; an app that is served from a document address gets the root query
parameter. The app url of the settings is used when it is configured. The
fragment is dropped, because another wiki opens at its home tiddler
*/
	HiveStore.prototype.getRootAddress = function(config,author,permlink,location) {
		var root = "@" + author + "/" + permlink,
			current = null;
		location = location || ((typeof window !== "undefined" && window.location) || null);
		if(location && location.href) {
			current = parseAddress(location.href);
		}
		var appUrl = String((config && config.appUrl) || "").trim();
		if(appUrl) {
			current = parseAddress(resolveAddress(appUrl,location && location.href)) || current;
		}
		if(!current) {
			return null;
		}
		var pathname = current.pathname,
			search = current.search;
		// A rooted address may carry the title of a tiddler after the root
		// post. The whole tail is replaced when the reader loads another wiki.
		if(/\/@[^/]+\/[^/]+(?:\/.+)?\/?$/.test(pathname)) {
			pathname = pathname.replace(/\/@[^/]+\/[^/]+(?:\/.+)?\/?$/,"/" + root);
		} else {
			// Keep the other query parameters, but replace an earlier root
			var params = search ? search.substring(1).split("&").filter(function(param) {
				return param && !/^root=/.test(param);
			}) : [];
			params.push("root=" + encodeURIComponent(root));
			search = "?" + params.join("&");
		}
		return current.origin + pathname + search;
	};

	/*
Update the address bar to the reader of a root post without reloading the
app, so that the next refresh loads the wiki that is loaded now
*/
	HiveStore.prototype.navigateToRoot = function(config,author,permlink) {
		var address = this.getRootAddress(config,author,permlink);
		if(!address || typeof window === "undefined" || !window.history || typeof window.history.replaceState !== "function") {
			return false;
		}
		try {
			window.history.replaceState({hiveRoot: "@" + author + "/" + permlink},"",address);
			return true;
		} catch(err) {
			// A configured app url may be on another origin, where the
			// history cannot be rewritten: navigate to the loaded wiki
			try {
				window.location.href = address;
				return true;
			} catch(navigateErr) {
				return false;
			}
		}
	};

	/*
Load the wiki from Hive. The callback is invoked with (err,result).
options.createIfMissing treats a root post that does not exist yet as the
address of a new wiki: the root post is pinned to that address and nothing
is loaded. options.replace removes the tiddlers of the previous wiki before
the new wiki is applied, so that a load from the control panel replaces the
wiki instead of merging the two. options.navigate updates the address bar
to the root post that was loaded. options.tiddler selects one tiddler and
the tiddlers that its transclusions depend on instead of the whole wiki
*/
	HiveStore.prototype.load = function(permlink,options,callback) {
		var self = this,
			config = this.getConfig(),
			remote = this.getRemoteState() || {},
			// The permlink may be given as a bare permlink, as
			// @author/permlink or as a full url of the post. An author
			// given with the permlink is read instead of the configured
			// account, so that the wiki of another account can be loaded
			parsed = util.parsePermlink(permlink),
			author;
		if(typeof options === "function") {
			callback = options;
			options = {};
		}
		options = options || {};
		callback = callback || function() {};
		if(parsed) {
			author = parsed.author || remote.author || config.account;
			permlink = parsed.permlink;
		} else {
			author = remote.author || config.account;
			permlink = remote.permlink;
		}
		if(!author) {
			return callback("No Hive account name has been configured. Please enter your Hive account name in the control panel.");
		}
		if(!permlink) {
			return callback("There is no Hive post to load. Please save the wiki first, or enter the permlink of the root post.");
		}
		this.setStatus("Reading the Hive post " + permlink + "...");
		this.api.getContent(author,permlink,function(err,rootContent) {
			if(err) {
				self.setStatus("");
				return callback(err);
			}
			if(!rootContent) {
				if(options.createIfMissing) {
					var pinned = self.adoptRoot(author,permlink);
					self.setStatus("The Hive post @" + author + "/" + permlink + " does not exist yet. A new wiki will be created there when it is saved.");
					return callback(null,{created: true,author: pinned.author,permlink: pinned.permlink,wikiid: pinned.wikiid,added: 0,updated: 0,removed: 0,skipped: 0,comments: 0});
				}
				self.setStatus("");
				return callback("Could not find a Hive post with the permlink " + permlink);
			}
			var metadata = self.getTw5Metadata(rootContent);
			if(!metadata || !util.isRootMetadata(metadata)) {
				self.setStatus("");
				return callback("The Hive post " + permlink + " is not a TiddlyWiki5 wiki");
			}
			// The permlink of the root post names the parent of the replies
			// that reply to the wiki itself
			metadata.rootPermlink = permlink;
			metadata.owner = rootContent.author || author;
			// A selective reader only needs the tiddler replies of the root
			// post. Using the shallow call also avoids a request for the
			// children of every tiddler that the service worker filtered out
			var getReplies = options.tiddler ? self.getRootReplies : self.getAllReplies;
			getReplies.call(self,author,permlink,function(err,replies) {
				if(err) {
					self.setStatus("");
					return callback(err);
				}
				// A reader that asks for a single tiddler only applies that
				// tiddler and the tiddlers that its transclusions depend on.
				// The service worker filters the replies already; this keeps
				// the same behaviour when the wiki is loaded without it.
				if(options.tiddler) {
					replies = util.selectTiddlerReplies(replies,options.tiddler);
				}
				var previousState = self.getRemoteState() || {},
					sameWiki = previousState.wikiid === metadata.wikiid,
					// The root post carries the address of its reader. It is
					// remembered with the wiki, so that the bodies that a
					// save publishes do not depend on the alias that the app
					// happens to be opened at
					rootMetadata = self.parseMetadata(rootContent),
					canonicalUrl = config.canonicalUrl || (rootMetadata && rootMetadata.canonical_url) || (sameWiki ? previousState.canonicalUrl : "") || self.getRootAddress(config,author,permlink) || "";
				// The previous wiki is only removed once the new root post
				// and its replies have been read, so that a failed load
				// leaves the wiki that is loaded in place
				if(options.replace) {
					self.clearLoadedWiki(sameWiki);
				}
				self.applyReplies(config,metadata,replies,function(err,summary) {
					if(err) {
						self.setStatus("");
						return callback(err);
					}
					// The root post is on the chain now, so the content of
					// this wiki no longer comes from the local database
					self.clearLocalWikiFlag();
					self.setRemoteState({
						author: author,
						wikiid: metadata.wikiid,
						permlink: permlink,
						url: self.getUrl(config,permlink,author),
						canonicalUrl: canonicalUrl,
						saved: sameWiki ? (previousState.saved || "") : "",
						tiddlers: sameWiki ? (previousState.tiddlers || {}) : {},
						proposals: sameWiki ? (previousState.proposals || {}) : {}
					});
					// The record of the proposals was synced before the
					// replies were applied, so that accepted proposals could
					// be recognized while loading them.
					// Pin the location of the wiki in the settings, so that
					// the field shows the wiki that is loaded and a save
					// operates on it
					self.wiki.addTiddler(new $tw.Tiddler({title: CONFIG_PREFIX + "permalink",text: "@" + author + "/" + permlink}));
					if(options.replace) {
						self.openLoadedWiki(metadata.index);
					}
					if(options.navigate) {
						self.navigateToRoot(config,author,permlink);
					}
					self.setStatus("Loaded " + summary.added + " tiddler(s) from " + self.getUrl(config,permlink,author));
					callback(null,summary);
				});
			});
		});
	};

	/*
Add the tiddlers of the replies to the wiki
*/
	/*
	Merge a reply that holds the registry of the hosted copies of the
	images into the wiki. The entries of the chain win, and the entries
	that the wiki of the user holds and the chain does not carry are kept,
	so that an upload that has not been saved yet survives a refresh. The
	registry is not written when the merged entries are the entries that
	the wiki holds already
	*/
	HiveStore.prototype.applyImageRegistryReply = function(text,existing,summary) {
		var entries = util.getImageRegistryEntries(text),
			localEntries = existing ? util.getImageRegistryEntries(String(existing.fields.text || "")) : null,
			title;
		for(title in localEntries) {
			if(!entries[title]) {
				entries[title] = localEntries[title];
			}
		}
		var mergedText = util.makeImageRegistryText(entries);
		if(existing && mergedText === String(existing.fields.text || "")) {
		// The registry of the chain does not add or change anything
			summary.skipped++;
			return;
		}
		var fields = {title: util.IMAGE_REGISTRY_TITLE,type: "application/json",text: mergedText};
		this.wiki.addTiddler(existing ? new $tw.Tiddler(existing,fields) : new $tw.Tiddler(fields));
		if(existing) {
			summary.updated++;
		} else {
			summary.added++;
		}
	};

	/*
	Fill the fields that the image tiddlers of the wiki are missing from
	the registry of the hosted copies: the url and the hash of the hosted
	copy and the settings of the image. Fields that a tiddler carries are
	never changed. The number of the images that were changed is returned
	*/
	HiveStore.prototype.hydrateImagesFromRegistry = function() {
		var self = this,
			registryTiddler = this.wiki.getTiddler(util.IMAGE_REGISTRY_TITLE),
			entries = registryTiddler ? util.getImageRegistryEntries(String(registryTiddler.fields.text || "")) : {},
			hydrated = 0;
		Object.keys(entries).forEach(function(title) {
			var tiddler = self.wiki.getTiddler(title);
			if(!tiddler || !util.isImageTiddler(tiddler)) {
				return;
			}
			var fields = util.getImageRegistryHydration(entries[title],tiddler);
			if(fields) {
				self.wiki.addTiddler(new $tw.Tiddler(tiddler,fields));
				hydrated++;
			}
		});
		return hydrated;
	};

	HiveStore.prototype.applyReplies = function(config,rootMetadata,replies,callback) {
		var self = this,
			summary = {added: 0,updated: 0,removed: 0,skipped: 0,comments: 0},
			byTitle = {},
			comments = [],
			plainReplies = [],
			htmlApps = [],
			// Load the approval list before the transient proposal tiddlers
			// are built, so that an accepted proposal can be told apart
			// from a pending one.
			proposalsRegistry = (this.syncProposals(replies),this.getProposalsRegistry().proposals || {}),
			owner = String(rootMetadata.owner || "").toLowerCase(),
			isArtifactReply = function(reply,metadata) {
				metadata = metadata || self.parseMetadata(reply) || {};
				return String(metadata.format || "").toLowerCase() === "chunk" ||
					/^sha384-[a-f0-9]{96}(?:-chunk-\d+)?$/i.test(String(reply.permlink || "")) ||
					(String(metadata.app || "").indexOf("hive-shim/") === 0 && String(metadata.title || "").indexOf("Artifact: ") === 0);
			};
		(replies || []).forEach(function(reply) {
			var metadata = self.getTw5Metadata(reply);
			if(!metadata) {
				var full = self.parseMetadata(reply) || {};
				if(isArtifactReply(reply,full)) {
				// Artifacts and their base64 chunks belong to a shim
				// application, not to the story of the wiki
					return;
				}
				if(String(full.app || "").indexOf("hive-shim/") === 0 && String(full.format || "").toLowerCase() === "html") {
				// A shim application posted as a reply to this wiki's root
				// is opened as an html tiddler of the wiki.
					htmlApps.push({reply: reply,metadata: full});
					return;
				}
				// A reply without tw5 metadata is an ordinary comment of the
				// Hive. It is loaded as a transient tiddler that holds the
				// tiddler or the reply that it replies to as a tag
				if(reply.body || reply.permlink) {
					plainReplies.push(reply);
				}
				return;
			}
			if(metadata.type === "comment" || metadata.type === "proposal") {
				// A reply that is a comment is a proposed change or a comment on
				// the tiddler that it replies to. It is loaded as a transient
				// tiddler that holds the replied to tiddler as a tag
				comments.push({reply: reply,metadata: metadata});
				return;
			}
			if(metadata.type !== "tiddler" && !util.isTiddlerMetadata(metadata)) {
				return;
			}
			if(owner && reply.author && String(reply.author).toLowerCase() !== owner) {
			// Only the owner of the root post can publish official
			// tiddlers. A tw5-typed reply from another account is still
			// loaded as a searchable proposed tiddler with its tags, but
			// with module-type renamed by the comment/proposal loader.
				comments.push({reply: reply,metadata: $tw.utils.extend({},metadata,{type: "proposal"})});
				return;
			}
			if(isManagedTitle(metadata.title)) {
			// The listing of the proposals and the transient tiddlers of
			// the proposals are generated by the plugin: the replies that
			// a broad publish filter once broadcast for them are ignored
				summary.skipped++;
				return;
			}
			// The permlink of the reply and the permlink of its parent are
			// needed to match the replies of proposals and comments with the
			// tiddlers that they reply to, and the dates of the post are
			// the dates of the published content
			metadata.replyPermlink = reply.permlink;
			metadata.parentPermlink = reply.parent_permlink;
			metadata.postCreated = reply.created || "";
			metadata.postModified = reply.last_update || reply.modified || reply.created || "";
			if(!byTitle[metadata.title]) {
				byTitle[metadata.title] = [];
			}
			byTitle[metadata.title].push(metadata);
		});
		Object.keys(byTitle).forEach(function(title) {
			var parts = byTitle[title].sort(function(a,b) {
					return (a.part || 1) - (b.part || 1);
				}),
				deleted = parts.some(function(part) { return part.deleted; }),
				existing = self.wiki.getTiddler(title);
			if(deleted) {
				if(config.pullMode === "overwrite" && existing) {
					self.wiki.deleteTiddler(title);
					summary.removed++;
				}
				return;
			}
			if(config.pullMode !== "overwrite" && existing) {
				summary.skipped++;
				return;
			}
			var text = parts.map(function(part) { return part.text || ""; }).join(""),
				fields = parts[0].fields || {};
			if(title === util.IMAGE_REGISTRY_TITLE) {
			// The registry of the hosted copies of the images is merged
			// instead of replaced, see applyImageRegistryReply
				self.applyImageRegistryReply(text,existing,summary);
				return;
			}
			if(!text && fields[util.IMAGE_URL_FIELD] && util.isImageTiddler({fields: {type: fields.type}})) {
			// An image that is not stored on the chain is loaded from the
			// image hoster of the Hive
				fields = $tw.utils.extend({},fields);
				fields._canonical_uri = fields[util.IMAGE_URL_FIELD];
			}
			var payload = {
				title: title,
				text: text,
				fields: fields,
				tags: parts[0].tags || [],
				// The dates of the Hive post are the dates of the published
				// content: the reader takes them instead of the dates that
				// the tiddler carried in the wiki that published it, which
				// are often the dates of the demo content of the shell. The
				// dates are normalized to datestamps, because the created
				// and modified fields are parsed into dates when a tiddler
				// is constructed and the ISO timestamps of the chain cannot
				// be parsed by the field module
				created: util.toTiddlerDate(parts[0].postCreated || parts[0].created),
				modified: util.toTiddlerDate(parts[0].postModified || parts[0].modified)
			};
			if(existing) {
				var ignore = util.LOCAL_IMAGE_FIELDS.slice();
				if(String(payload.text || "")) {
				// A copy on the chain is not about the hosted copy: its url
				// is ignored, see contentIsSame
					ignore.push(util.IMAGE_URL_FIELD);
				}
				// The payload of the local tiddler has the shape of the
				// payload of the reply: the fields that are not published
				// are dropped
				var local = util.getTiddlerPayload(existing);
				if(sameContent(
					{title: local.title,text: local.text,fields: local.fields,tags: local.tags,created: payload.created,modified: payload.modified},
					{title: payload.title,text: payload.text,fields: payload.fields,tags: payload.tags,created: payload.created,modified: payload.modified},
					ignore)) {
				// The chain carries the same content as the local tiddler:
				// the local tiddler is kept, so that a refresh does not
				// lose the fields of the hosted copy of an image that the
				// chain does not carry, such as the url of the hosted
				// copy and the settings of the image
					summary.skipped++;
					return;
				}
				summary.updated++;
			} else {
				summary.added++;
			}
			self.wiki.addTiddler(util.payloadToTiddler(payload));
		});
		// The registry of the hosted copies of the images fills the fields
		// that the image tiddlers of this wiki are missing: the url and the
		// hash of the hosted copy and the settings of the image, which the
		// copies of the images on the chain do not carry. Only missing
		// fields are filled, so that the settings of the wiki of the user
		// are not changed by a refresh
		summary.hydrated = this.hydrateImagesFromRegistry();
		// The comments and the proposals are loaded as transient tiddlers
		// that hold the tiddler that they reply to as a tag, and that hold
		// a tag that marks them as a proposed change or a comment
		var titlesByPermlink = {};
		Object.keys(byTitle).forEach(function(title) {
			byTitle[title].forEach(function(part) {
				titlesByPermlink[part.replyPermlink || ""] = title;
			});
		});
		htmlApps.forEach(function(entry) {
			var reply = entry.reply,
				metadata = entry.metadata,
				title = String(metadata.title || ("@" + (reply.author || "unknown") + "/" + reply.permlink)).trim();
			// The canonical text of an application reply is its html body.
			// It is tagged as external so that saving this wiki does not
			// publish it again as a tw5 tiddler reply.
			self.wiki.addTiddler(new $tw.Tiddler({
				title: title,
				text: reply.body || "",
				type: "text/html",
				tags: ["$:/hive/external"],
				"hive.author": reply.author || "",
				"hive.permlink": reply.permlink || "",
				"hive.canonical-url": metadata.canonical_url || "",
				created: util.toTiddlerDate(reply.created),
				modified: util.toTiddlerDate(reply.last_update || reply.modified || reply.created)
			}));
			titlesByPermlink[reply.permlink] = title;
			summary.added++;
		});
		comments.forEach(function(comment) {
			var metadata = comment.metadata,
				metadataTags = $tw.utils.isArray(metadata.tags) ? metadata.tags.slice(0) : (metadata.tags ? [metadata.tags] : []),
				transientTags = [],
				repliedTo = null;
			metadataTags.forEach(function(tag) {
				if(tag === util.COMMENT_TAG) {
					return;
				}
				if(!repliedTo) {
					// The first tag that is not a marker names the tiddler to reply to
					repliedTo = tag;
				}
				transientTags.push(tag);
			});
			if(!repliedTo && comment.reply.parent_permlink) {
				// A proposal names the tiddler that it proposes a change to
				// by the parent of its reply, or proposes a new tiddler when
				// it replies to the root post directly
				repliedTo = titlesByPermlink[comment.reply.parent_permlink] || null;
			}
			if(repliedTo && transientTags.indexOf(repliedTo) === -1) {
				transientTags.push(repliedTo);
			}
			transientTags.push(util.COMMENT_TAG);
			var commentTitle = metadata.title + (metadata.type === "proposal" ? " (proposal by " + (comment.reply.author || "unknown") + ")" : ""),
				fields = $tw.utils.extend({},metadata.fields),
				accepted = metadata.type === "proposal" &&
					proposalsRegistry[comment.reply.permlink] &&
					proposalsRegistry[comment.reply.permlink].status === "accepted";
			if(!accepted && fields["module-type"] !== undefined) {
			// A pending or rejected proposal must never execute as a
			// startup or other module when the wiki opens. Keep the field
			// for review under a name that the module loader ignores.
				fields["proposed-module-type"] = fields["module-type"];
				delete fields["module-type"];
			}
			self.wiki.addTiddler(util.payloadToTiddler({
				title: commentTitle,
				text: metadata.text,
				fields: fields,
				tags: transientTags,
				created: util.toTiddlerDate(metadata.created),
				modified: util.toTiddlerDate(metadata.modified)
			}));
			// The title of the transient tiddler names the reply, so that
			// the replies that reply to this reply can be tagged with it
			titlesByPermlink[comment.reply.permlink] = commentTitle;
			summary.comments++;
		});
		// The ordinary replies of the Hive are loaded as transient tiddlers
		// that hold the tiddler or the reply that they reply to as a tag.
		// A reply of a reply is tagged with the tiddler of the reply that
		// it replies to, or with the permlink of it when the reply is not
		// part of the wiki
		var replyTitles = {},
			replyByPermlink = {},
			usedTitles = {};
		plainReplies.forEach(function(reply) {
			replyByPermlink[reply.permlink] = reply;
		});
		Object.keys(byTitle).forEach(function(title) {
			usedTitles[title] = true;
		});
		Object.keys(titlesByPermlink).forEach(function(permlink) {
			usedTitles[titlesByPermlink[permlink]] = true;
		});
		var resolveReply = function(reply) {
			if(replyTitles[reply.permlink]) {
				return replyTitles[reply.permlink];
			}
			var inProgress = resolveReply.inProgress = resolveReply.inProgress || {};
			if(inProgress[reply.permlink]) {
			// A reply of itself: the permlink of the reply names the parent
				return reply.parent_permlink || "";
			}
			inProgress[reply.permlink] = true;
			var parentPermlink = reply.parent_permlink || "",
				parentTitle;
			if(rootMetadata.rootPermlink && parentPermlink === rootMetadata.rootPermlink) {
			// The reply replies to the root post, which is the wiki itself
				parentTitle = rootMetadata.wikititle || "Home";
			} else if(titlesByPermlink[parentPermlink]) {
				parentTitle = titlesByPermlink[parentPermlink];
			} else if(replyByPermlink[parentPermlink]) {
				parentTitle = resolveReply(replyByPermlink[parentPermlink]) || parentPermlink;
			} else {
				parentTitle = parentPermlink;
			}
			var base = parentTitle + " (reply by " + (reply.author || "unknown") + ")",
				title = usedTitles[base] ? base + " " + util.hashString(reply.permlink).substring(0,8) : base;
			usedTitles[title] = true;
			replyTitles[reply.permlink] = title;
			delete inProgress[reply.permlink];
			var tags = [];
			if(parentTitle) {
				tags.push(parentTitle);
			}
			tags.push(util.REPLY_TAG);
			self.wiki.addTiddler(util.payloadToTiddler({
				title: title,
				text: reply.body || "",
				fields: {type: util.replyType(reply.json_metadata)},
				tags: tags,
				created: util.toTiddlerDate(reply.created),
				modified: util.toTiddlerDate(reply.last_update || reply.modified || reply.created)
			}));
			summary.comments++;
			return title;
		};
		plainReplies.forEach(function(reply) {
			resolveReply(reply);
		});
		callback(null,summary);
	};

	exports.HiveStore = HiveStore;
	exports.CONFIG_PREFIX = CONFIG_PREFIX;
	exports.DEFAULT_PREFIX = DEFAULT_PREFIX;
	exports.STATUS_TIDDLER = STATUS_TIDDLER;
	exports.REMOTE_TIDDLER = REMOTE_TIDDLER;
	exports.PROPOSALS_TIDDLER = PROPOSALS_TIDDLER;
	exports.PROPOSAL_LIST_TIDDLER = PROPOSAL_LIST_TIDDLER;
	exports.MAX_TEXT_LENGTH = MAX_TEXT_LENGTH;
	exports.MAX_METADATA_LENGTH = MAX_METADATA_LENGTH;

})();
