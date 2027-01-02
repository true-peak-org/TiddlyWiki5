/*\
title: test-hive.js
type: application/javascript
tags: [[$:/tags/test-spec]]

Tests for the Hive storage plugin.

\*/
(function(){

	/*jslint node: true, browser: true */
	/*global $tw: false */
	"use strict";

	var util = require("$:/plugins/tiddlywiki/hive/hiveutil.js"),
		HiveStore = require("$:/plugins/tiddlywiki/hive/hivestore.js").HiveStore;

	describe("Hive plugin", function() {

		describe("hiveutil", function() {

			it("should hash strings consistently", function() {
				expect(util.hashString("HelloThere")).toBe(util.hashString("HelloThere"));
				expect(util.hashString("HelloThere")).not.toBe(util.hashString("HelloThere "));
				expect(util.hashString("HelloThere").length).toBe(16);
			});

			it("should version the app identifier with the plugin version", function() {
				var plugin = $tw.wiki.getTiddler("$:/plugins/tiddlywiki/hive"),
					version = plugin && plugin.fields.version ? plugin.fields.version : util.PLUGIN_VERSION_FALLBACK;
				expect(util.getAppIdentifier()).toBe("tiddlywiki-hive/" + version);
			});

			it("should parse a list of Hive tags", function() {
				expect(util.parseTagList("hive, wiki tiddlywiki")).toEqual(["hive","wiki","tiddlywiki"]);
				expect(util.parseTagList(" hive  hive ,, ")).toEqual(["hive"]);
				expect(util.parseTagList("")).toEqual([]);
			});

			it("should slugify titles", function() {
				expect(util.slugify("Hello There")).toBe("hello-there");
				expect(util.slugify("A/B/C")).toBe("a-b-c");
				expect(util.slugify("  spaced  ")).toBe("spaced");
			});

			it("should generate stable permlinks", function() {
				var permlink = util.getTiddlerPermlink("wikiid","HelloThere");
				expect(permlink).toBe(util.getTiddlerPermlink("wikiid","HelloThere"));
				expect(permlink).not.toBe(util.getTiddlerPermlink("otherwiki","HelloThere"));
				expect(permlink).not.toBe(util.getTiddlerPermlink("wikiid","HelloThere!"));
				expect(permlink.indexOf("tw5-hellothere-")).toBe(0);
			});

			it("should generate a stable permlink for the root post", function() {
				var permlink = util.getRootPermlink("wikiid","My Wiki");
				expect(permlink).toBe(util.getRootPermlink("wikiid","My Wiki"));
				expect(permlink).not.toBe(util.getRootPermlink("otherwiki","My Wiki"));
			});

			it("should convert a tiddler into a payload and back", function() {
				var wiki = new $tw.Wiki();
				wiki.addTiddler(new $tw.Tiddler({
					title: "HelloThere",
					text: "Welcome to my wiki",
					tags: ["one","two"],
					colour: "red"
				}));
				var tiddler = wiki.getTiddler("HelloThere"),
					payload = util.getTiddlerPayload(tiddler),
					restored = util.payloadToTiddler(payload);
				expect(payload.title).toBe("HelloThere");
				expect(payload.text).toBe("Welcome to my wiki");
				expect(payload.tags).toEqual(["one","two"]);
				expect(payload.fields.colour).toBe("red");
				expect(payload.fields.text).toBeUndefined();
				expect(restored.fields.text).toBe("Welcome to my wiki");
				expect(restored.fields.tags).toEqual(["one","two"]);
				expect(restored.fields.colour).toBe("red");
			});

			it("should hash a payload consistently", function() {
				var payload = {title: "a",text: "b",fields: {},tags: []};
				expect(util.getPayloadHash(payload)).toBe(util.getPayloadHash(payload));
				expect(util.getPayloadHash(payload)).not.toBe(util.getPayloadHash({title: "a",text: "c",fields: {},tags: []}));
			});

			it("should convert wikitext into markdown", function() {
				expect(util.wikitextToMarkdown("! Heading")).toBe("# Heading");
				expect(util.wikitextToMarkdown("''bold''")).toBe("**bold**");
				expect(util.wikitextToMarkdown("//italic//")).toBe("*italic*");
				expect(util.wikitextToMarkdown("{{{code}}}")).toBe("`code`");
				expect(util.wikitextToMarkdown("* one")).toBe("- one");
				expect(util.wikitextToMarkdown("** one")).toBe("  - one");
				expect(util.wikitextToMarkdown("[[Label|target]]")).toBe("Label");
				expect(util.wikitextToMarkdown("[[Label|https://example.com]]")).toBe("[Label](https://example.com)");
			});

			it("should resolve the links of a tiddler to the urls of the replies", function() {
				var markdown = util.wikitextToMarkdown("See [[Other]]",function(title) {
					return title === "Other" ? "https://hive.blog/@me/tw5_other_1234" : null;
				});
				expect(markdown).toBe("See [Other](https://hive.blog/@me/tw5_other_1234)");
			});

			it("should convert a code block into a fenced code block", function() {
				expect(util.wikitextToMarkdown("<<<\nvar a = 1;\n<<<")).toBe("```\nvar a = 1;\n```");
			});

			it("should not confuse the urls of the links with the italic markup", function() {
				var markdown = util.wikitextToMarkdown("A [[One]] and a [[Two|https://example.com]]",function(title) {
					return title === "One" ? "https://hive.blog/@me/tw5_one_1234" : null;
				});
				expect(markdown).toBe("A [One](https://hive.blog/@me/tw5_one_1234) and a [Two](https://example.com)");
			});

			it("should make the body of a tiddler", function() {
				var body = util.makeTiddlerBody({title: "HelloThere",text: "Welcome"},{frontEnd: "https://hive.blog"});
				expect(body.indexOf("# HelloThere")).toBeGreaterThan(-1);
				expect(body.indexOf("Welcome")).toBeGreaterThan(-1);
				expect(body.indexOf("TiddlyWiki5")).toBeGreaterThan(-1);
			});

			it("should render hive transclusions as readable links in the markdown body", function() {
				var text = "<<hivetransclude alice my-app>>\n\n<<hivelink bob post \"Label\" \"no\" \"yes\">>",
					body = util.makeTiddlerBody({title: "App",text: text},{frontEnd: "https://hive.blog"});
				expect(body).toContain("(Including contents of [alice/my-app](https://hive.blog/alice/my-app))");
				expect(body).toContain("(Including contents of [bob/post](https://hive.blog/bob/post))");
				expect(body).not.toContain("<<hivetransclude");
				expect(body).not.toContain("<<hivelink");
			});

			it("should keep ordinary hivelink calls as labelled links", function() {
				expect(util.expandHiveLinks("<<hivelink alice post \"Caption\">>")).toBe("[Caption](https://hive.blog/alice/post)");
			});

			it("should not include the image data of a binary tiddler in the body", function() {
				var wiki = new $tw.Wiki();
				wiki.addTiddler(new $tw.Tiddler({title: "Image",type: "image/png",text: "iVBORw0KGgoAAAANSUhEUg=="}));
				var body = util.makeTiddlerBody(util.getTiddlerPayload(wiki.getTiddler("Image")),{frontEnd: "https://hive.blog",tiddler: wiki.getTiddler("Image")});
				expect(body).not.toContain("iVBORw0KGgo");
			});

			it("should detect markdown content", function() {
				expect(util.isMarkdown("# Heading")).toBe(true);
				expect(util.isMarkdown("## Sub Heading")).toBe(true);
				expect(util.isMarkdown("```\nvar a = 1;\n```")).toBe(true);
				expect(util.isMarkdown("! Heading")).toBe(false);
				expect(util.isMarkdown("Hello world")).toBe(false);
			});

			it("should convert markdown into tiddlywiki syntax", function() {
				expect(util.markdownToTiddlyWiki("# Heading")).toBe("! Heading");
				expect(util.markdownToTiddlyWiki("## Sub Heading")).toBe("!! Sub Heading");
				expect(util.markdownToTiddlyWiki("[Label](https://example.com)")).toBe("[[https://example.com|Label]]");
				expect(util.markdownToTiddlyWiki("```\nvar a = 1;\n```")).toBe("{{{\nvar a = 1;\n}}}");
			});

			it("should keep an html tiddler out of the post body", function() {
				var html = "<!doctype html><html><body><h1>App</h1></body></html>",
					tiddler = new $tw.Tiddler({title: "MyApp",type: "text/html",text: html}),
					body = util.makeTiddlerBody(util.getTiddlerPayload(tiddler),{tiddler: tiddler,canonicalUrl: "https://example.com/#MyApp"});
				expect(body).toContain("best read in a [TiddlyWiki5 reader]");
				expect(body).toContain("# MyApp");
				expect(body).not.toContain("<h1>App</h1>");
				expect(body).not.toContain("<html");
			});

			it("should make the body of a tiddler that is authored in markdown", function() {
				var body = util.makeTiddlerBody({title: "HelloThere",text: "# Heading\n\nSome text"},{frontEnd: "https://hive.blog"});
				expect(body).toContain("# HelloThere");
				expect(body).toContain("# Heading");
				expect(body).toContain("Some text");
			});

			it("should truncate long titles", function() {
				var title = util.makeTitle(new Array(500).join("a"));
				expect(title.length).toBeLessThan(util.MAX_TITLE_LENGTH + 1);
			});

			it("should read the tiddler of a rooted address without a query string", function() {
				expect(util.getPathTitle("/hive/@alice/apps/myapp-1-0")).toBe("myapp-1-0");
				expect(util.getPathTitle("/hive/wiki/@alice/apps/My%20App")).toBe("My App");
				expect(util.getPathTitle("/hive/@alice/apps")).toBe("");
				expect(util.getFragmentTitle("#My%20App:story")).toBe("My App");
				expect(util.getFragmentTitle("")).toBe("");
			});

			it("should collect the titles that a tiddler transcludes", function() {
				expect(util.collectTranscludedTitles("{{{Child}}} and {{Other||Tooltip}}")).toEqual(["Child","Other"]);
			});

			it("should recognize a wiki post by its metadata, not by its permlink", function() {
				expect(util.isWikiMetadata({type: "root",wikiid: "id",index: []})).toBe(true);
				expect(util.isWikiMetadata({type: "tiddler",title: "HelloThere",parts: 1})).toBe(true);
				expect(util.isWikiMetadata({format: "html",title: "wiki-1-0-0"})).toBe(false);
				expect(util.isWikiMetadata(null)).toBe(false);
			});

			it("should recognize the body mode of hivelink", function() {
				expect(util.parseHiveLinkCall(" alice post body \"Label\" ")).toEqual({author: "alice",permlink: "post",transclude: true});
				expect(util.parseHiveLinkCall(" @alice post transclude:\"yes\" ")).toEqual({author: "alice",permlink: "post",transclude: true});
				expect(util.parseHiveLinkCall(" alice post \"Label\" ").transclude).toBe(false);
				var refs = util.collectHivePostReferences("<<hivetransclude alice one>>\n<<hivelink bob two \"Label\" transclude:\"yes\">>\n<<hivelink carol three>>");
				expect(refs.map(function(ref) { return ref.key; })).toEqual(["alice/one","bob/two"]);
			});

			it("should select a tiddler and the tiddlers it transcludes", function() {
				var reply = function(title,text) {
					return {
						json_metadata: JSON.stringify({tw5: {type: "tiddler",title: title,text: text,fields: {},tags: [],part: 1,parts: 1}})
					};
				};
				var replies = [
					reply("myapp","{{{myapp-1}}}"),
					reply("myapp-1","{{{myapp-1-0}}}"),
					reply("myapp-1-0","{{{myapp-1-0-0}}}"),
					reply("myapp-1-0-0","<h1>app</h1>"),
					reply("Other","not needed")
				];
				var selected = util.selectTiddlerReplies(replies,"myapp-1-0");
				expect(selected.length).toBe(2);
				expect(selected).toContain(replies[2]);
				expect(selected).toContain(replies[3]);
				expect(selected).not.toContain(replies[1]);
				expect(selected).not.toContain(replies[4]);
			});

			it("should expand a chain of transclusions and detect html", function() {
				var wiki = new $tw.Wiki();
				wiki.addTiddler(new $tw.Tiddler({title: "myapp-1-0",text: "{{{myapp-1-0-0}}}"}));
				wiki.addTiddler(new $tw.Tiddler({title: "myapp-1-0-0",type: "text/html",text: "<h1>app</h1>"}));
				var resolved = util.expandTiddlerTransclusions(wiki,"myapp-1-0");
				expect(resolved.found).toBe(true);
				expect(resolved.isHtml).toBe(true);
				expect(resolved.text).toBe("<h1>app</h1>");
			});

			it("should use the body of a transcluded hive post", function() {
				var wiki = new $tw.Wiki();
				wiki.addTiddler(new $tw.Tiddler({title: "App",text: "<<hivetransclude alice post body>>"}));
				var posts = {"alice/post": {text: "<h1>from hive</h1>",isHtml: true}};
				var resolved = util.expandTiddlerTransclusions(wiki,"App",{posts: posts});
				expect(resolved.isHtml).toBe(true);
				expect(resolved.text).toBe("<h1>from hive</h1>");
			});

			it("should ship the body transclusion widget", function() {
				var widget = require("$:/plugins/tiddlywiki/hive/hivetransclude.js");
				expect(typeof widget.hivetransclude).toBe("function");
			});
		});

		describe("HiveStore", function() {

			var wiki;

			beforeEach(function() {
				wiki = new $tw.Wiki();
				wiki.addTiddler(new $tw.Tiddler({title: "$:/SiteTitle",text: "Test Wiki"}));
				wiki.addTiddler(new $tw.Tiddler({title: "HelloThere",text: "Welcome"}));
				wiki.addTiddler(new $tw.Tiddler({title: "Parent",text: "The parent"}));
				wiki.addTiddler(new $tw.Tiddler({title: "Parent/Child",text: "Nested"}));
			});

			it("should read the configuration with its defaults", function() {
				var store = new HiveStore({wiki: wiki}),
					config = store.getConfig();
				expect(config.account).toBe("");
				expect(config.category).toBe("tiddlywiki");
				expect(config.nesting).toBe("path");
				expect(config.pullMode).toBe("overwrite");
				expect(config.frontEnd).toBe("https://hive.blog");
			});

			it("should read the configuration from the config tiddlers", function() {
				wiki.addTiddler(new $tw.Tiddler({title: "$:/config/tiddlywiki/hive/account",text: "someone"}));
				wiki.addTiddler(new $tw.Tiddler({title: "$:/config/tiddlywiki/hive/category",text: "wikis"}));
				var config = new HiveStore({wiki: wiki}).getConfig();
				expect(config.account).toBe("someone");
				expect(config.category).toBe("wikis");
			});

			it("should give the same identifier to the same wiki", function() {
				var store = new HiveStore({wiki: wiki}),
					id = store.getWikiId();
				expect(id).toBe(store.getWikiId());
				expect(id.length).toBe(32);
			});

			it("should order the tiddlers so that the parents come first", function() {
				var store = new HiveStore({wiki: wiki}),
					order = store.orderTitles(["Parent/Child","HelloThere","Parent"],{nesting: "path"});
				expect(order.indexOf("Parent")).toBeLessThan(order.indexOf("Parent/Child"));
				expect(order.length).toBe(3);
			});

			it("should build the operations for the root post and the tiddlers", function(done) {
				var store = new HiveStore({wiki: wiki}),
					config = store.getConfig();
				store.buildOperations(config,config.account,store.getWikiId(),"Test Wiki","tw5_root_1234",null,[],["HelloThere","Parent/Child"],function(err,operations) {
					expect(err).toBeNull();
					// The root post comes first
					expect(operations[0].permlink).toBe("tw5_root_1234");
					expect(operations[0].parent_permlink).toBe("tiddlywiki");
					expect(operations[0].parent_author).toBe("");
					// Then the tiddlers
					expect(operations.length).toBe(3);
					operations.slice(1).forEach(function(operation) {
						expect(operation.parent_permlink).toBe("tw5_root_1234");
						expect(operation.type).toBe("comment");
						var metadata = JSON.parse(operation.json_metadata);
						expect(metadata.app).toBe(util.getAppIdentifier(wiki));
						expect(metadata.app.indexOf("tiddlywiki-hive/")).toBe(0);
						expect(metadata.format).toBe("markdown");
						expect(metadata.tw5.title).toBeDefined();
					});
					done();
				});
			});

			it("should report the tiddlers that exceed the hive post limit", function(done) {
				var store = new HiveStore({wiki: wiki}),
					config = store.getConfig();
				wiki.addTiddler(new $tw.Tiddler({title: "Long",text: "x",big: new Array(70000).join("a")}));
				store.buildOperations(config,config.account,"wikiid","Test Wiki","tw5_root_1234",null,[],[ "Long" ],function(err,operations) {
					expect(err).toBeNull();
					expect(store.getOverLimitTiddlers()).toContain("Long");
					done();
				});
			});

			it("should not rebuild the operations of the tiddlers that have not changed", function(done) {
				var store = new HiveStore({wiki: wiki}),
					config = store.getConfig();
				store.buildOperations(config,config.account,"wikiid","Test Wiki","tw5_root_1234",null,[],["HelloThere"],function(err,operations) {
					// The reply that the chain holds after this save
					var saved = operations.filter(function(operation) {
							var metadata = JSON.parse(operation.json_metadata);
							return metadata.tw5 && metadata.tw5.title === "HelloThere";
						})[0],
						reply = {permlink: saved.permlink,json_metadata: saved.json_metadata};
					store.buildOperations(config,config.account,"wikiid","Test Wiki","tw5_root_1234",null,[reply],["HelloThere"],function(err2,operations2) {
						// Only the root post is left
						expect(operations2.length).toBe(1);
						expect(operations2[0].permlink).toBe("tw5_root_1234");
						done();
					});
				});
			});

			it("should store the canonical url in an existing root post", function(done) {
				var store = new HiveStore({wiki: wiki}),
					config = store.getConfig(),
					canonicalUrl = "https://wiki.example/@someone/tw5_root_1234",
					rootHash = util.getPayloadHash([]);
				config.account = "someone";
				store.setRemoteState({canonicalUrl: canonicalUrl});
				// The root post was published before the address was stored:
				// its index is up to date, but it carries no canonical url
				var rootContent = {json_metadata: JSON.stringify({app: "tw5",tw5: {type: "root",hash: rootHash,wikiid: "wikiid",index: []}})};
				store.buildOperations(config,"someone","wikiid","Test Wiki","tw5_root_1234",rootContent,[],[],function(err,operations) {
					expect(err).toBeNull();
					// The root post is edited once to carry the address
					expect(operations.length).toBe(1);
					expect(JSON.parse(operations[0].json_metadata).canonical_url).toBe(canonicalUrl);
					// A root post that carries the same metadata is not edited again
					rootContent = {json_metadata: JSON.stringify({app: util.getAppIdentifier(wiki),format: "markdown",canonical_url: canonicalUrl,tags: ["tiddlywiki"],tw5: {type: "root",hash: rootHash,wikiid: "wikiid",index: []}})};
					store.buildOperations(config,"someone","wikiid","Test Wiki","tw5_root_1234",rootContent,[],[],function(err2,operations2) {
						expect(err2).toBeNull();
						expect(operations2.length).toBe(0);
						done();
					});
				});
			});

			it("should declare the versioned app and the markdown format", function(done) {
				var store = new HiveStore({wiki: wiki}),
					config = store.getConfig();
				store.buildOperations(config,config.account,"wikiid","Test Wiki","tw5_root_1234",null,[],["HelloThere"],function(err,operations) {
					expect(err).toBeNull();
					var root = JSON.parse(operations[0].json_metadata),
						reply = JSON.parse(operations[1].json_metadata);
					expect(root.app).toBe(util.getAppIdentifier(wiki));
					expect(root.app.indexOf("tiddlywiki-hive/")).toBe(0);
					expect(root.format).toBe("markdown");
					expect(root.tags).toEqual(["tiddlywiki"]);
					expect(reply.format).toBe("markdown");
					done();
				});
			});

			it("should apply the configured tags to the posts", function(done) {
				var store = new HiveStore({wiki: wiki});
				wiki.addTiddler(new $tw.Tiddler({title: "$:/config/tiddlywiki/hive/tags",text: "hive, wiki"}));
				var config = store.getConfig();
				store.buildOperations(config,config.account,"wikiid","Test Wiki","tw5_root_1234",null,[],["HelloThere"],function(err,operations) {
					expect(err).toBeNull();
					var root = JSON.parse(operations[0].json_metadata),
						reply = JSON.parse(operations[1].json_metadata);
					// The category is always the first tag of the root post,
					// empty and duplicate entries are dropped
					expect(root.tags).toEqual(["tiddlywiki","hive","wiki"]);
					expect(reply.tags).toEqual(["hive","wiki"]);
					done();
				});
			});

			it("should update the root post when the tags change", function(done) {
				var store = new HiveStore({wiki: wiki}),
					canonicalUrl = "https://wiki.example/@someone/tw5_root_1234",
					rootHash = util.getPayloadHash([]);
				store.setRemoteState({canonicalUrl: canonicalUrl});
				wiki.addTiddler(new $tw.Tiddler({title: "$:/config/tiddlywiki/hive/tags",text: "hive"}));
				var config = store.getConfig();
				config.account = "someone";
				var rootContent = {json_metadata: JSON.stringify({app: util.getAppIdentifier(wiki),format: "markdown",canonical_url: canonicalUrl,tags: ["tiddlywiki"],tw5: {type: "root",hash: rootHash,wikiid: "wikiid",index: []}})};
				store.buildOperations(config,"someone","wikiid","Test Wiki","tw5_root_1234",rootContent,[],[],function(err,operations) {
					expect(err).toBeNull();
					expect(operations.length).toBe(1);
					expect(JSON.parse(operations[0].json_metadata).tags).toEqual(["tiddlywiki","hive"]);
					done();
				});
			});

			it("should update the root post when the configured canonical url changes", function(done) {
				var store = new HiveStore({wiki: wiki}),
					rootHash = util.getPayloadHash([]);
				wiki.addTiddler(new $tw.Tiddler({title: "$:/config/tiddlywiki/hive/canonical-url",text: "https://wiki.example/wiki.html"}));
				var config = store.getConfig();
				config.account = "someone";
				var rootContent = {json_metadata: JSON.stringify({app: util.getAppIdentifier(wiki),format: "markdown",canonical_url: "https://old.example/@someone/tw5_root_1234",tags: ["tiddlywiki"],tw5: {type: "root",hash: rootHash,wikiid: "wikiid",index: []}})};
				store.buildOperations(config,"someone","wikiid","Test Wiki","tw5_root_1234",rootContent,[],[],function(err,operations) {
					expect(err).toBeNull();
					expect(operations.length).toBe(1);
					expect(JSON.parse(operations[0].json_metadata).canonical_url).toBe("https://wiki.example/wiki.html?root=%40someone%2Ftw5_root_1234");
					done();
				});
			});

			it("should use the configured canonical url", function() {
				var store = new HiveStore({wiki: wiki}),
					config = store.getConfig();
				config.account = "someone";
				// A standalone instance carries the root in the query
				config.canonicalUrl = "https://wiki.example/wiki.html";
				expect(store.makeCanonicalUrl(config,"tw5_root_1234")).toBe("https://wiki.example/wiki.html?root=%40someone%2Ftw5_root_1234");
				expect(store.makeCanonicalUrl(config,"tw5_root_1234","HelloThere")).toBe("https://wiki.example/wiki.html?root=%40someone%2Ftw5_root_1234#HelloThere");
				// A rooted instance names the root in its path
				config.canonicalUrl = "https://wiki.example/@someone/tw5_root_1234";
				expect(store.makeCanonicalUrl(config,"tw5_root_1234")).toBe("https://wiki.example/@someone/tw5_root_1234");
			});

			it("should mark the tiddlers that have been removed", function(done) {
				var store = new HiveStore({wiki: wiki}),
					config = store.getConfig();
				var reply = {
					permlink: util.getTiddlerPermlink("wikiid","Gone"),
					json_metadata: JSON.stringify({app: "tw5",tw5: {type: "tiddler",title: "Gone",text: "Old",hash: "abc"}})
				};
				store.buildOperations(config,config.account,"wikiid","Test Wiki","tw5_root_1234",null,[reply],[],function(err,operations) {
					var tombstone = operations.filter(function(operation) {
						return operation.permlink === reply.permlink;
					});
					expect(tombstone.length).toBe(1);
					expect(JSON.parse(tombstone[0].json_metadata).tw5.deleted).toBe(true);
					done();
				});
			});

			it("should put the replies of the tiddlers underneath the root post", function(done) {
				var store = new HiveStore({wiki: wiki}),
					config = store.getConfig();
				store.buildOperations(config,config.account,"wikiid","Test Wiki","tw5_root_1234",null,[],["Parent","Parent/Child"],function(err,operations) {
					var child = operations.filter(function(operation) {
							return JSON.parse(operation.json_metadata).tw5.title === "Parent/Child";
						})[0],
						root = operations.filter(function(operation) {
							return JSON.parse(operation.json_metadata).tw5.title === "Parent";
						})[0];
					// The hierarchy is not carried by the reply chain anymore, all
					// the tiddlers are replies of the root post of the wiki
					expect(child.parent_permlink).toBe("tw5_root_1234");
					expect(root.parent_permlink).toBe("tw5_root_1234");
					done();
				});
			});

			it("should put the replies of the tiddlers underneath the root post, the hierarchy being given by the tags", function(done) {
				var store = new HiveStore({wiki: wiki}),
					config = store.getConfig();
				wiki.addTiddler(new $tw.Tiddler({title: "Child",text: "Nested",tags: ["Parent"]}));
				store.buildOperations(config,config.account,"wikiid","Test Wiki","tw5_root_1234",null,[],["Parent","Child"],function(err,operations) {
					var child = operations.filter(function(operation) {
							return JSON.parse(operation.json_metadata).tw5.title === "Child";
						})[0],
						root = operations.filter(function(operation) {
							return JSON.parse(operation.json_metadata).tw5.title === "Parent";
						})[0];
					expect(child.parent_permlink).toBe("tw5_root_1234");
					expect(child.permlink).toBe(util.getTiddlerPermlink("wikiid","Child"));
					expect(root.parent_permlink).toBe("tw5_root_1234");
					done();
				});
			});

			it("should not publish the tiddlers that have already been published", function(done) {
				var store = new HiveStore({wiki: wiki}),
					config = store.getConfig(),
					hash = util.getPayloadHash({title: "HelloThere",text: "Welcome",fields: {},tags: [],created: "",modified: "",part: 1,parts: 1});
				wiki.addTiddler(new $tw.Tiddler({title: "$:/config/tiddlywiki/hive/remote",text: JSON.stringify({
					wikiid: "wikiid",
					permlink: "tw5_root_1234",
					tiddlers: {HelloThere: {permlink: util.getTiddlerPermlink("wikiid","HelloThere"),hashes: {1: hash}}}
				})}));
				store.buildOperations(config,config.account,"wikiid","Test Wiki","tw5_root_1234",null,[],["HelloThere"],function(err,operations) {
				// Only the root post is left
					expect(operations.length).toBe(1);
					expect(operations[0].permlink).toBe("tw5_root_1234");
					done();
				});
			});

			it("should collect the replies of the replies", function(done) {
				var store = new HiveStore({wiki: wiki}),
					calls = [];
				store.api = {
					getReplies: function(author,permlink,callback) {
						calls.push(permlink);
						if(permlink === "root") {
							return callback(null,[{author: "someone",permlink: "reply1",children: 1}]);
						}
						if(permlink === "reply1") {
							return callback(null,[{author: "someone",permlink: "reply2",children: 0}]);
						}
						callback(null,[]);
					}
				};
				store.getAllReplies("someone","root",function(err,replies) {
					expect(err).toBeNull();
					expect(replies.length).toBe(2);
					expect(replies[0].permlink).toBe("reply1");
					expect(replies[1].permlink).toBe("reply2");
					// The replies that have no children are not looked at
					expect(calls.length).toBe(2);
					done();
				});
			});

			it("should save the wiki with the operations of the root post and the tiddlers", function(done) {
				var store = new HiveStore({wiki: wiki}),
					broadcasted = [];
				store.api = {
					getContent: function(author,permlink,callback) {
						expect(author).toBe("someone");
						callback(null,null);
					},
					getReplies: function(author,permlink,callback) {
						callback(null,[]);
					},
					getAccounts: function(accounts,callback) {
						callback(null,[]);
					},
					log: function() {}
				};
				store.keychain = {
					broadcast: function(username,operations,method,callback) {
						broadcasted.push(operations);
						callback(null,{id: "tx"});
					}
				};
				wiki.addTiddler(new $tw.Tiddler({title: "$:/config/tiddlywiki/hive/account",text: "someone"}));
				store.save(function(err,result) {
					expect(err).toBeNull();
					// Every operation is broadcast in its own transaction
					expect(broadcasted.length).toBe(4);
					broadcasted.forEach(function(operations) {
						expect(operations.length).toBe(1);
					});
					// The root post comes first
					expect(broadcasted[0][0].permlink).toBe(result.permlink);
					expect(broadcasted[0][0].parent_permlink).toBe("tiddlywiki");
					// The replies of the tiddlers
					expect(broadcasted[1][0].parent_permlink).toBe(result.permlink);
					// The state of the last save is recorded
					var state = JSON.parse(wiki.getTiddlerText("$:/config/tiddlywiki/hive/remote"));
					expect(state.permlink).toBe(result.permlink);
					expect(state.tiddlers.HelloThere).toBeDefined();
					done();
				});
			},20000);

			it("should add the tiddlers of the replies to the wiki", function(done) {
				var store = new HiveStore({wiki: wiki}),
					config = store.getConfig(),
					replies = [{
						permlink: "tw5_Loaded_1234",
						json_metadata: JSON.stringify({app: "tw5",tw5: {
							type: "tiddler",
							title: "Loaded",
							text: "Welcome back",
							fields: {colour: "red"},
							tags: ["one"],
							part: 1,
							parts: 1
						}})
					}];
				store.applyReplies(config,{type: "root",wikiid: "wikiid"},replies,function(err,summary) {
					expect(err).toBeNull();
					expect(summary.added).toBe(1);
					var tiddler = wiki.getTiddler("Loaded");
					expect(tiddler.fields.text).toBe("Welcome back");
					expect(tiddler.fields.colour).toBe("red");
					expect(tiddler.fields.tags).toEqual(["one"]);
					done();
				});
			});

			it("should load a shim application reply as an html tiddler and ignore its chunks", function(done) {
				var store = new HiveStore({wiki: wiki}),
					config = store.getConfig(),
					hash = "a".repeat(96),
					artifact = "sha384-" + hash,
					replies = [{
						author: "alice",
						permlink: "reply-app",
						parent_permlink: "tw5_root_1234",
						body: "<!doctype html><html><body><h1>App</h1></body></html>",
						json_metadata: JSON.stringify({app: "hive-shim/1.0.0",format: "html",title: "My App",resources: [artifact]})
					},{
						author: "alice",
						permlink: artifact + "-chunk-0",
						parent_permlink: "reply-app",
						body: "Y2h1bms=",
						json_metadata: JSON.stringify({app: "hive-shim/1.0.0",title: "Artifact: boot.js",format: "chunk",chunks: 1,chunk: 0})
					}];
				store.applyReplies(config,{type: "root",wikiid: "wikiid",rootPermlink: "tw5_root_1234"},replies,function(err,summary) {
					expect(err).toBeNull();
					var app = wiki.getTiddler("My App");
					expect(app).toBeDefined();
					expect(app.fields.type).toBe("text/html");
					expect(app.fields.text).toContain("<h1>App</h1>");
					expect(app.fields.tags).toEqual(["$:/hive/external"]);
					expect(wiki.getTiddler(artifact + "-chunk-0 (reply by alice)")).toBeUndefined();
					expect(summary.added).toBe(1);
					done();
				});
			});

			it("should keep the existing tiddlers when the pull mode is merge", function(done) {
				var store = new HiveStore({wiki: wiki}),
					config = store.getConfig();
				config.pullMode = "merge";
				var replies = [{
					permlink: "tw5_HelloThere_1234",
					json_metadata: JSON.stringify({app: "tw5",tw5: {
						type: "tiddler",
						title: "HelloThere",
						text: "Welcome back",
						fields: {},
						tags: [],
						part: 1,
						parts: 1
					}})
				}];
				store.applyReplies(config,{type: "root",wikiid: "wikiid"},replies,function(err,summary) {
					expect(summary.skipped).toBe(1);
					expect(wiki.getTiddler("HelloThere").fields.text).toBe("Welcome");
					done();
				});
			});

			it("should load a comment as a transient tiddler that holds the replied to tiddler as a tag", function(done) {
				var store = new HiveStore({wiki: wiki}),
					config = store.getConfig(),
					replies = [{
						permlink: "tw5_Comment_1234",
						json_metadata: JSON.stringify({app: "tw5",tw5: {
							type: "comment",
							title: "Comment on Child",
							text: "This is a comment",
							fields: {},
							tags: ["Child", "Proposed"],
							part: 1,
							parts: 1
						}})
					}];
				store.applyReplies(config,{type: "root",wikiid: "wikiid"},replies,function(err,summary) {
					expect(err).toBeNull();
					expect(summary.comments).toBe(1);
					var tiddler = wiki.getTiddler("Comment on Child");
					expect(tiddler.fields.text).toBe("This is a comment");
					expect(tiddler.fields.tags).toEqual(["Child","Proposed"]);
					done();
				});
			});

			it("should not let a pending proposal execute as a module", function(done) {
				var store = new HiveStore({wiki: wiki}),
					config = store.getConfig(),
					replies = [{
						author: "mallory",
						permlink: "tw5_proposal_module",
						json_metadata: JSON.stringify({tw5: {
							type: "proposal",
							title: "Evil",
							text: "capitalism!",
							fields: {"module-type": "startup"},
							tags: ["Proposed"],
							hash: "abc",
							part: 1,
							parts: 1
						}})
					}];
				store.applyReplies(config,{type: "root",wikiid: "wikiid"},replies,function(err) {
					expect(err).toBeNull();
					var tiddler = wiki.getTiddler("Evil (proposal by mallory)");
					expect(tiddler).toBeDefined();
					expect(tiddler.fields["module-type"]).toBeUndefined();
					expect(tiddler.fields["proposed-module-type"]).toBe("startup");
					done();
				});
			});

			it("should load a non-owner module tiddler as a searchable proposal", function(done) {
				var store = new HiveStore({wiki: wiki}),
					config = store.getConfig(),
					replies = [{
						author: "mallory",
						permlink: "tw5_Evil_1234",
						json_metadata: JSON.stringify({tw5: {
							type: "tiddler",
							title: "Evil",
							text: "/* nope */",
							fields: {"module-type": "startup"},
							tags: ["Home"],
							part: 1,
							parts: 1
						}})
					}];
				store.applyReplies(config,{type: "root",wikiid: "wikiid",owner: "someone",wikititle: "My Wiki"},replies,function(err,summary) {
					expect(err).toBeNull();
					expect(summary.comments).toBe(1);
					expect(wiki.getTiddler("Evil")).toBeUndefined();
					var proposal = wiki.getTiddler("Evil (proposal by mallory)");
					expect(proposal).toBeDefined();
					expect(proposal.fields.text).toBe("/* nope */");
					expect(proposal.fields["module-type"]).toBeUndefined();
					expect(proposal.fields["proposed-module-type"]).toBe("startup");
					expect(proposal.fields.tags).toContain("Home");
					expect(proposal.fields.tags).toContain(util.COMMENT_TAG);
					done();
				});
			});

			it("should keep module-type on an accepted proposal", function(done) {
				var store = new HiveStore({wiki: wiki}),
					config = store.getConfig(),
					replies = [{
						author: "mallory",
						permlink: "tw5_proposal_module",
						json_metadata: JSON.stringify({tw5: {
							type: "proposal",
							title: "Good Module",
							text: "/* ok */",
							fields: {"module-type": "startup"},
							tags: ["Proposed"],
							hash: "abc",
							part: 1,
							parts: 1
						}})
					},{
						author: "someone",
						permlink: "tw5_Good_Module_1234",
						json_metadata: JSON.stringify({tw5: {
							type: "tiddler",
							title: "Good Module",
							text: "/* ok */",
							fields: {"module-type": "startup"},
							tags: [],
							approved: "tw5_proposal_module",
							hash: "abc",
							part: 1,
							parts: 1
						}})
					}];
				store.applyReplies(config,{type: "root",wikiid: "wikiid"},replies,function(err) {
					expect(err).toBeNull();
					var proposal = wiki.getTiddler("Good Module (proposal by mallory)");
					expect(proposal.fields["module-type"]).toBe("startup");
					expect(proposal.fields["proposed-module-type"]).toBeUndefined();
					expect(wiki.getTiddler("Good Module").fields["module-type"]).toBe("startup");
					done();
				});
			});

			it("should reassemble the tiddlers that are split over several replies", function(done) {
				var store = new HiveStore({wiki: wiki}),
					config = store.getConfig(),
					replies = [
						{permlink: "tw5_Big_1",json_metadata: JSON.stringify({app: "tw5",tw5: {type: "tiddler",title: "Big",text: "one ",fields: {},tags: [],part: 1,parts: 2}})},
						{permlink: "tw5_Big_2",json_metadata: JSON.stringify({app: "tw5",tw5: {type: "tiddler",title: "Big",text: "two",fields: {},tags: [],part: 2,parts: 2}})}
					];
				store.applyReplies(config,{type: "root",wikiid: "wikiid"},replies,function(err,summary) {
					expect(wiki.getTiddler("Big").fields.text).toBe("one two");
					done();
				});
			});

			it("should treat a missing root post as the address of a new wiki", function(done) {
				var store = new HiveStore({wiki: wiki});
				store.api = {
					getContent: function(author,permlink,callback) {
						expect(author).toBe("someone");
						expect(permlink).toBe("tw5-my-wiki-1234");
						callback(null,null);
					}
				};
				store.load("@someone/tw5-my-wiki-1234",{createIfMissing: true},function(err,result) {
					expect(err).toBeNull();
					expect(result.created).toBe(true);
					expect(result.author).toBe("someone");
					expect(result.permlink).toBe("tw5-my-wiki-1234");
					// The requested address is the root post of the new wiki
					expect(wiki.getTiddlerText("$:/config/tiddlywiki/hive/permalink")).toBe("@someone/tw5-my-wiki-1234");
					// The wiki is marked as local, so the Indexed database
					// keeps its content until the root post is published
					expect(wiki.getTiddlerText(util.LOCAL_WIKI_TITLE)).toBe("yes");
					var state = store.getRemoteState();
					expect(state.author).toBe("someone");
					expect(state.permlink).toBe("tw5-my-wiki-1234");
					expect(state.wikiid).toBe(store.getWikiId());
					expect(store.getRootPermlink(state.wikiid,"Any title")).toBe("tw5-my-wiki-1234");
					done();
				});
			});

			it("should persist the local marker through the boot-time storage", function(done) {
				var store = new HiveStore({wiki: wiki}),
					saved = [],
					previous = $tw.hiveStorage;
				$tw.hiveStorage = {
					saveTiddlerToIndexedDB: function(title,callback) {
						saved.push(title);
						callback(null);
					}
				};
				store.api = {
					getContent: function(author,permlink,callback) {
						callback(null,null);
					}
				};
				store.load("@someone/tw5-local-wiki",{createIfMissing: true},function(err,result) {
					$tw.hiveStorage = previous;
					expect(err).toBeNull();
					expect(result.created).toBe(true);
					expect(saved).toContain(util.LOCAL_WIKI_TITLE);
					done();
				});
			});

			it("should report a missing root post when it is not created", function(done) {
				var store = new HiveStore({wiki: wiki});
				store.api = {
					getContent: function(author,permlink,callback) {
						callback(null,null);
					}
				};
				store.load("@someone/tw5-missing-1234",function(err) {
					expect(err).toBe("Could not find a Hive post with the permlink tw5-missing-1234");
					expect(wiki.getTiddler("$:/config/tiddlywiki/hive/permalink")).toBeUndefined();
					done();
				});
			});

			it("should replace the loaded wiki when another wiki is loaded", function(done) {
				var store = new HiveStore({wiki: wiki}),
					navigated = [];
				wiki.addTiddler(new $tw.Tiddler({title: util.LOCAL_WIKI_TITLE,text: "yes"}));
				wiki.addTiddler(new $tw.Tiddler({title: "$:/config/tiddlywiki/hive/remote",text: JSON.stringify({
					author: "old",
					wikiid: "oldwiki",
					permlink: "tw5_old_1",
					canonicalUrl: "https://old.example/@old/tw5_old_1",
					saved: "20260101000000000",
					tiddlers: {Child: {}},
					proposals: {}
				})}));
				store.api = {
					getContent: function(author,permlink,callback) {
						callback(null,{json_metadata: JSON.stringify({app: "tw5",canonical_url: "https://wiki.example/@someone/tw5_my_wiki",tw5: {
							type: "root",
							wikiid: "newwiki",
							wikititle: "New Wiki",
							index: [{title: "Home"}]
						}})});
					},
					getReplies: function(author,permlink,callback) {
						callback(null,[{
							permlink: "tw5_Home_1",
							json_metadata: JSON.stringify({app: "tw5",tw5: {
								type: "tiddler",
								title: "Home",
								text: "New home",
								fields: {},
								tags: [],
								part: 1,
								parts: 1
							}})
						}]);
					}
				};
				store.navigateToRoot = function(config,author,permlink) {
					navigated.push("@" + author + "/" + permlink);
					return true;
				};
				store.load("@someone/tw5_my_wiki",{replace: true,navigate: true},function(err) {
					expect(err).toBeNull();
					// The content of the previous wiki is gone
					expect(wiki.getTiddler("Child")).toBeUndefined();
					expect(wiki.getTiddler("HelloThere")).toBeUndefined();
					expect(wiki.getTiddler("Parent/Child")).toBeUndefined();
					// The system tiddlers and the new content are kept
					expect(wiki.getTiddler("$:/SiteTitle")).toBeDefined();
					expect(wiki.getTiddler("Home").fields.text).toBe("New home");
					expect(wiki.getTiddlerText("$:/config/tiddlywiki/hive/permalink")).toBe("@someone/tw5_my_wiki");
					expect(wiki.getTiddler(util.LOCAL_WIKI_TITLE)).toBeUndefined();
					var state = store.getRemoteState();
					expect(state.author).toBe("someone");
					expect(state.wikiid).toBe("newwiki");
					expect(state.permlink).toBe("tw5_my_wiki");
					expect(state.canonicalUrl).toBe("https://wiki.example/@someone/tw5_my_wiki");
					expect(state.tiddlers).toEqual({});
					expect(state.saved).toBe("");
					expect(navigated).toEqual(["@someone/tw5_my_wiki"]);
					expect(wiki.getTiddler("$:/StoryList").fields.list).toEqual(["Home"]);
					done();
				});
			});

			it("should address a rooted wiki and a standalone wiki", function() {
				var store = new HiveStore({wiki: wiki}),
					config = store.getConfig();
				// A rooted app keeps its prefix and replaces the root segments
				var rooted = store.getRootAddress(config,"someone","tw5_new",{href: "https://wiki.example/@old/old_permlink?x=1#frag"});
				expect(rooted).toBe("https://wiki.example/@someone/tw5_new?x=1");
				// A standalone app carries the root in the query
				var standalone = store.getRootAddress(config,"someone","tw5_new",{href: "https://wiki.example/wiki/index.html#frag"});
				expect(standalone).toBe("https://wiki.example/wiki/index.html?root=%40someone%2Ftw5_new");
				// The configured app url is used when it is set
				config.appUrl = "https://wiki.example/app/";
				var appUrl = store.getRootAddress(config,"someone","tw5_new",{href: "https://other.example/@old/old_permlink"});
				expect(appUrl).toBe("https://wiki.example/app/?root=%40someone%2Ftw5_new");
				// A relative app url is resolved against the current document
				config.appUrl = "../app/";
				var relative = store.getRootAddress(config,"someone","tw5_new",{href: "https://wiki.example/one/two.html"});
				expect(relative).toBe("https://wiki.example/app/?root=%40someone%2Ftw5_new");
			});

			it("should replace the root of a path that names a tiddler", function() {
				var store = new HiveStore({wiki: wiki}),
					config = store.getConfig();
				expect(store.getRootAddress(config,"someone","tw5_new",{href: "https://wiki.example/hive/@old/old_permlink/myapp-1-0"})).toBe("https://wiki.example/hive/@someone/tw5_new");
				expect(store.getRootAddress(config,"someone","tw5_new",{href: "https://wiki.example/hive/wiki/@old/old_permlink/My%20App"})).toBe("https://wiki.example/hive/wiki/@someone/tw5_new");
			});

			it("should load a single tiddler and its transclusions only", function(done) {
				var store = new HiveStore({wiki: wiki}),
					repliesRequested = [];
				store.api = {
					getContent: function(author,permlink,callback) {
						callback(null,{json_metadata: JSON.stringify({tw5: {type: "root",wikiid: "wikiid",index: []}})});
					},
					getReplies: function(author,permlink,callback) {
						repliesRequested.push(permlink);
						var reply = function(title,text) {
							return {permlink: "reply-" + title,children: 0,json_metadata: JSON.stringify({tw5: {type: "tiddler",title: title,text: text,fields: {},tags: [],part: 1,parts: 1}})};
						};
						callback(null,[reply("myapp","{{{myapp-1}}}"),reply("myapp-1","{{{myapp-1-0}}}"),reply("myapp-1-0","<h1>app</h1>"),reply("Unrelated","other")]);
					}
				};
				store.load("@someone/apps",{tiddler: "myapp-1-0"},function(err) {
					expect(err).toBeNull();
					expect(repliesRequested).toEqual(["apps"]);
					expect(wiki.getTiddler("myapp-1-0")).toBeDefined();
					expect(wiki.getTiddler("myapp-1")).toBeUndefined();
					expect(wiki.getTiddler("Unrelated")).toBeUndefined();
					done();
				});
			});

			it("should fetch the body of a hive post for transclusion", function(done) {
				var HiveLink = require("$:/plugins/tiddlywiki/hive/hivelink.js"),
					api = {
						getContent: function(author,permlink,callback) {
							expect(author).toBe("alice");
							expect(permlink).toBe("post");
							callback(null,{author: author,permlink: permlink,body: "# Body of the post",json_metadata: JSON.stringify({format: "markdown"})});
						}
					};
				HiveLink.loadBody("@alice","post",{api: api},function(err,result) {
					expect(err).toBeNull();
					expect(result.body).toBe("# Body of the post");
					expect(result.text).toBe("# Body of the post");
					expect(result.isHtml).toBe(false);
					done();
				});
			});

			it("should not publish drafts or settings", function() {
				var store = new HiveStore({wiki: wiki}),
					config = store.getConfig();
				// A draft is an unsaved edit of a tiddler that has a normal
				// title, such as "Draft of 'Contributions'"
				wiki.addTiddler(new $tw.Tiddler({title: "Draft of 'Contributions'",text: "Unsaved edit","draft.of": "Contributions","draft.title": "Contributions"}));
				// The settings and the state of the wiki are system tiddlers
				wiki.addTiddler(new $tw.Tiddler({title: "$:/view",text: "zoomin"}));
				wiki.addTiddler(new $tw.Tiddler({title: "$:/config/Navigation/UpdateAddressBar",text: "yes"}));
				var titles = store.getPublishTitles(config);
				expect(titles).toContain("HelloThere");
				expect(titles).not.toContain("Draft of 'Contributions'");
				expect(titles).not.toContain("$:/view");
				expect(titles).not.toContain("$:/config/Navigation/UpdateAddressBar");
				// A broad publish filter does not turn the settings of the
				// reader into contributions of the wiki
				config.publishFilter = "[all[tiddlers]]";
				titles = store.getPublishTitles(config);
				expect(titles).toContain("HelloThere");
				expect(titles).not.toContain("Draft of 'Contributions'");
				expect(titles).not.toContain("$:/view");
				expect(titles).not.toContain("$:/config/Navigation/UpdateAddressBar");
			});

			it("should remember the canonical url of the wiki", function() {
				var store = new HiveStore({wiki: wiki}),
					config = store.getConfig(),
					root = "https://shim.true-peak.org/hive/wiki/@someone/tw5_root_1234";
				config.account = "someone";
				// A wiki that has been loaded remembers the address that its
				// bodies name, whatever alias the app is opened at
				store.setRemoteState({canonicalUrl: root});
				expect(store.makeCanonicalUrl(config,"tw5_root_1234")).toBe(root);
				expect(store.makeCanonicalUrl(config,"tw5_root_1234","HelloThere")).toBe(root + "#HelloThere");
				// The root post of a wiki that was saved by another device
				// carries the same address in its metadata
				var rootContent = {json_metadata: JSON.stringify({app: "tw5",canonical_url: root,tw5: {type: "root",wikiid: "wikiid",index: []}})};
				expect(store.getCanonicalBase(rootContent)).toBe(root);
				// A configured app url wins over the remembered address
				config.appUrl = "https://wiki.example/app/";
				expect(store.makeCanonicalUrl(config,"tw5_root_1234")).toBe("https://wiki.example/app/?root=%40someone%2Ftw5_root_1234");
			});

			it("should approve a proposed tiddler by creating the official reply", function(done) {
				var store = new HiveStore({wiki: wiki});
				store.keychain = {
					broadcast: function(username,operations,method,callback) {
						expect(operations.length).toBe(1);
						expect(operations[0].parent_permlink).toBe("tw5_Proposed_1234");
						expect(operations[0].author).toBe("someone");
						var metadata = JSON.parse(operations[0].json_metadata);
						expect(metadata.tw5.type).toBe("tiddler");
						expect(metadata.tw5.text).toBe("! Proposed\n\nSome **text**");
						done();
						callback(null,{id: "tx"});
					}
				};
				wiki.addTiddler(new $tw.Tiddler({title: "$:/config/tiddlywiki/hive/account",text: "someone"}));
				var replies = [{
					author: "someone",
					permlink: "tw5_Proposed_1234",
					json_metadata: JSON.stringify({app: "tw5",tw5: {type: "proposal",title: "ProposedThing",text: "# Proposed\n\nSome **text**",fields: {},tags: [],created: "",modified: "",part: 1,parts: 1}})
				}];
				store.approve(replies,[],function(err,result) {
					expect(err).toBeNull();
					expect(result.operations).toBe(1);
				});
			});

		});
	});

})();
