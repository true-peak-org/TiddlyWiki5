/*\
title: $:/plugins/tiddlywiki/hive/hivetransclude.js
type: application/javascript
module-type: widget

Transclusion widget for the body mode of the hivelink procedure.

	<<hivetransclude accountId permlink>>
	<$hivetransclude author="accountId" permlink="permlink"/>

The body of the Hive post is fetched and rendered in place, instead of
showing a hyperlink that loads the post when it is clicked. The widget is
also used by <<hivelink ... transclude:"yes">>.

\*/
(function(){

	/*jslint node: true, browser: true */
	/*global $tw: false */
	"use strict";

	var Widget = require("$:/core/modules/widgets/widget.js").widget,
		HiveLink = require("$:/plugins/tiddlywiki/hive/hivelink.js"),
		util = require("$:/plugins/tiddlywiki/hive/hiveutil.js");

	var HiveTranscludeWidget = function(parseTreeNode,options) {
		this.initialise(parseTreeNode,options);
	};

	HiveTranscludeWidget.prototype = new Widget();

	/*
	Render a placeholder and fill it when the post has been fetched. The
	placeholder keeps the position of the transclusion in the DOM, so that
	the rest of the tiddler does not have to be rendered again
	*/
	HiveTranscludeWidget.prototype.render = function(parent,nextSibling) {
		this.computeAttributes();
		this.execute();
		this.parentDomNode = parent;
		var tag = this.parseTreeNode && this.parseTreeNode.isBlock ? "div" : "span",
			node = this.document.createElement(tag);
		node.className = "tc-hivetransclude";
		parent.insertBefore(node,nextSibling);
		this.domNodes.push(node);
		this.loadCount = (this.loadCount || 0) + 1;
		var count = this.loadCount,
			self = this;
		this.loadBody(function(err,result) {
			// A refresh or a change of the attributes started a newer fetch
			if(count !== self.loadCount) {
				return;
			}
			while(node.firstChild) {
				node.removeChild(node.firstChild);
			}
			if(err) {
				node.appendChild(self.document.createTextNode("Hive: " + err));
				return;
			}
			// The body of a Hive post is markdown; convert the common markup
			// to wikitext so that headings and code blocks render as intended
			var type = result.isHtml ? "text/html" : "text/vnd.tiddlywiki",
				body = result.isHtml ? result.body : util.markdownToTiddlyWiki(result.body),
				parser = self.wiki.parseText(type,body,{
					parseAsInline: !tagIsBlock(self),
					_canonical_uri: result.canonicalUrl || ""
				}),
				content = self.wiki.makeWidget(parser,{
					parentWidget: self,
					document: self.document
				});
			content.render(node,null);
			self.contentWidget = content;
		});
	};

	/*
	Whether the transclusion was used as a block of a tiddler. The parse
	tree node records that at parse time; the tag of the placeholder is not
	used, because it is also read by code that runs before the render
	*/
	function tagIsBlock(widget) {
		return Boolean(widget.parseTreeNode && widget.parseTreeNode.isBlock);
	}

	HiveTranscludeWidget.prototype.execute = function() {
		this.author = this.getAttribute("author",this.getAttribute("accountId",""));
		this.permlink = this.getAttribute("permlink","");
		this.rpc = this.getAttribute("rpc",$tw.wiki.getTiddlerText("$:/config/tiddlywiki/hive/rpc") || "");
	};

	HiveTranscludeWidget.prototype.refresh = function(changedTiddlers) {
		var changedAttributes = this.computeAttributes();
		if(changedAttributes.author || changedAttributes.accountId || changedAttributes.permlink || changedAttributes.rpc) {
			this.refreshSelf();
			return true;
		}
		return this.contentWidget ? this.contentWidget.refresh(changedTiddlers) : false;
	};

	HiveTranscludeWidget.prototype.loadBody = function(callback) {
		HiveLink.loadBody(this.author,this.permlink,{wiki: this.wiki,rpc: this.rpc},callback);
	};

	exports["hivetransclude"] = HiveTranscludeWidget;

})();
