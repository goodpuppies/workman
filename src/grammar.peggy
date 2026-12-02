{
  let nextNodeId = 0;
  let nextLiftId = 0;
  let nextAnonymousMatchId = 0;
  let nextPlaceholderId = 0;
  let nextPipelineId = 0;
  function pipelineLambdaParams(body) {
    let input = body;
    while (input) {
      if (input.kind === "Block") input = input.items[0] ?? input.result;
      else if (input.kind === "Pipe" || input.kind === "Binary") input = input.left;
      else if (input.kind === "If") input = input.cond;
      else if (input.kind === "Panic") input = input.message;
      else if (input.kind === "FfiCall" || input.kind === "FfiGet") input = input.receiver;
      else if (input.kind === "Ascribed") input = input.value;
      else break;
    }
    return input?.kind === "Var" && input.name.startsWith("$wm_pipe_")
      ? [{ pattern: { kind: "PVar", name: input.name, node: input.node }, node: input.node }]
      : [];
  }
  // A match-arm pipeline (`Ctor => :> f`) binds the constructor payload as the pipe input.
  function matchArmPattern(pattern, body) {
    const input = pipelineLambdaParams(body)[0];
    if (!input) return pattern;
    if (pattern.kind !== "PCtor" || pattern.args.length !== 0) {
      error("a match-arm pipeline requires a constructor without an explicit payload pattern");
    }
    return { ...pattern, args: [input.pattern] };
  }
  function decodeLiteralBody(body) {
    const simple = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r",
      '"': '"', "'": "'", "\\": "\\", "`": "`", "$": "$" };
    let output = "";
    for (let index = 0; index < body.length; index += 1) {
      if (body[index] !== "\\") { output += body[index]; continue; }
      index += 1;
      const escaped = body[index];
      if (Object.hasOwn(simple, escaped)) { output += simple[escaped]; }
      else if (escaped === "^") {
        index += 1;
        output += String.fromCodePoint(body.charCodeAt(index) - 64);
      } else if (/[0-9]/.test(escaped)) {
        output += String.fromCodePoint(Number(body.slice(index, index + 3)));
        index += 2;
      } else if (escaped === "u") {
        if (body[index + 1] === "{") {
          const end = body.indexOf("}", index + 2);
          output += String.fromCodePoint(Number.parseInt(body.slice(index + 2, end), 16));
          index = end;
        } else {
          output += String.fromCodePoint(Number.parseInt(body.slice(index + 1, index + 5), 16));
          index += 4;
        }
      } else if (/[ \t\r\n\v\f]/.test(escaped)) {
        while (/[ \t\r\n\v\f]/.test(body[index])) index += 1;
        if (body[index] !== "\\") throw new Error("invalid string gap");
      } else { throw new Error("invalid string escape"); }
    }
    return output;
  }
  function span(loc) {
    return {
      line: loc.start.line,
      col: loc.start.column - 1,
      start: loc.start.offset,
      end: loc.end.offset,
    };
  }
  function node(loc) { return { id: nextNodeId++, span: span(loc) }; }
  function at(value, loc) { return { ...value, node: node(loc) }; }
  function atSpan(value, span) { return { ...value, node: { id: nextNodeId++, span } }; }
  function integerLiteral(kind, value, text, loc) {
    return at(Number.isSafeInteger(value) ? { kind, value } : { kind, value, exact: text }, loc);
  }
  function isDecl(value) {
    return value.kind === "ImportDecl" || value.kind === "LetDecl" ||
      value.kind === "JsImportDecl" || value.kind === "TypeDecl" || value.kind === "RecordDecl" ||
      value.kind === "ForeignTypeDecl";
  }
  function implicitVoid(entries, loc) {
    const last = entries.at(-1);
    const implicitStatement = last && !isDecl(last.item) ? last.item : undefined;
    return at({
      kind: "Void",
      implicitStatement,
      implicitTerminatorSpan: implicitStatement ? last.terminatorSpan : undefined,
    }, loc);
  }
  function spanFromStartToLoc(startNode, loc) {
    return {
      line: startNode.span.line,
      col: startNode.span.col,
      start: startNode.span.start,
      end: loc.end.offset,
    };
  }
  // A Revised Definition long identifier: LongX = StrId* x X. `qualifiers` is the
  // StrId* prefix, `id` the base identifier. `spelling` is display/emit only.
  function longId(first, rest) {
    const parts = [first, ...rest];
    return { qualifiers: parts.slice(0, -1), id: parts.at(-1) };
  }
  function spelling(path) {
    return path.qualifiers.length === 0 ? path.id : path.qualifiers.join(".") + "." + path.id;
  }
  /** Build a node carrying both the semantic long identifier and its spelling. */
  function longNode(kind, path, extra, loc) {
    return at({ kind, name: spelling(path), path, ...extra }, loc);
  }
  function mod(decls, loc) { return at({ kind: "Module", decls }, loc); }
  function topExpression(expr, loc) {
    const pattern = at({ kind: "PVar", name: "it" }, loc);
    const binding = at({ pattern, value: expr }, loc);
    return at({
      kind: "LetDecl",
      exported: true,
      recursive: false,
      bindings: [binding],
    }, loc);
  }
  function asCtor(expr) {
    if (expr.kind !== "TName" || (expr.path && expr.path.qualifiers.length > 0)) {
      throw new Error("variant members must be constructor names");
    }
    return { name: expr.name, args: expr.args, node: expr.node };
  }
  function nilExpr(loc) {
    return at({ kind: "Var", name: "Nil" }, loc);
  }
  function consExpr(head, tail, loc) {
    return at({ kind: "Call", callee: at({ kind: "Var", name: "Cons" }, loc), args: [head, tail] }, loc);
  }
  function listExpr(items, tail, loc) {
    return items.reduceRight((acc, item) => consExpr(item, acc, loc), tail ?? nilExpr(loc));
  }
  function nilPattern(loc) {
    return at({ kind: "PCtor", name: "Nil", args: [] }, loc);
  }
  function consPattern(head, tail, loc) {
    return at({ kind: "PCtor", name: "Cons", args: [head, tail] }, loc);
  }
  function listPattern(items, tail, loc) {
    return items.reduceRight((acc, item) => consPattern(item, acc, loc), tail ?? nilPattern(loc));
  }
  function recordField(name, value, loc) {
    return at({ kind: "Field", name, value }, loc);
  }
  function recordSpread(value, loc) {
    return at({ kind: "Spread", value }, loc);
  }
  function recordPatternField(name, pattern, loc) {
    return at({ name, pattern }, loc);
  }
  function jsonField(key, value, loc) {
    return at({ key, value }, loc);
  }
  function varExpr(name, loc) {
    return at({ kind: "Var", name }, loc);
  }
  function callExpr(callee, args, loc) {
    return at({ kind: "Call", callee, args }, loc);
  }
  function partialCall(callee, args, loc) {
    const params = [];
    const values = args.map(arg => {
      if (arg.kind !== "ArgumentPlaceholder") return arg;
      const name = `$wm_arg_${nextPlaceholderId++}`;
      params.push(at({ pattern: at({ kind: "PVar", name }, loc) }, loc));
      return at({ kind: "Var", name }, loc);
    });
    const body = at({ kind: "Call", callee, args: values }, loc);
    return params.length ? at({ kind: "Lambda", params, directives: [], body }, loc) : body;
  }
  function callExprAtSpan(callee, args, span) {
    return { kind: "Call", callee, args, node: { id: nextNodeId++, span } };
  }
  function tupleExpr(items, loc) {
    return at({ kind: "Tuple", items }, loc);
  }
  function matchExpr(values, arms, loc) {
    const value = values.length === 1 ? values[0] : tupleExpr(values, loc);
    return at({ kind: "Match", value, arms }, loc);
  }
  function anonymousMatchFn(arms, loc) {
    // `$` is valid in generated JavaScript identifiers but cannot be authored in
    // Workman identifiers, so this parameter cannot capture a user binding.
    const name = `$wm_match_${nextAnonymousMatchId++}`;
    const param = at({ pattern: at({ kind: "PVar", name }, loc) }, loc);
    const value = at({ kind: "Var", name }, loc);
    const body = at({ kind: "Match", value, arms }, loc);
    return at({ kind: "Lambda", params: [param], directives: [], body }, loc);
  }
  function liftedParam(name, loc) {
    return at({ pattern: at({ kind: "PVar", name }, loc) }, loc);
  }
  function liftedLambda(name, body, loc) {
    return at({ kind: "Lambda", params: [liftedParam(name, loc)], directives: [], body }, loc);
  }
  function ascribedExpr(value, annotation, loc) {
    return at({ kind: "Ascribed", value, annotation }, loc);
  }
  function ascribedPattern(pattern, annotation, loc) {
    return at({ kind: "PAscribed", pattern, annotation }, loc);
  }
  function maybeAscribedPattern(pattern, annotation, loc) {
    return annotation ? ascribedPattern(pattern, annotation, loc) : pattern;
  }
  function taskTupleLift(tasks, loc) {
    if (tasks.length === 0) {
      throw new Error("lifted Task tuple requires at least one task argument");
    }
    if (tasks.length === 1) return tasks[0];
    const names = tasks.map(() => `__wm_lift_${nextLiftId++}`);
    function build(index, values) {
      const name = names[index];
      const value = varExpr(name, loc);
      const nextValues = [...values, value];
      const body = index === tasks.length - 1
        ? tupleExpr(nextValues, loc)
        : build(index + 1, nextValues);
      return callExpr(
        longNode("Var", { qualifiers: ["Task"], id: index === tasks.length - 1 ? "map" : "andThen" }, {}, loc),
        [tasks[index], liftedLambda(name, body, loc)],
        loc,
      );
    }
    return build(0, []);
  }
  function carrierTupleLift(carrier, items, loc) {
    if (items.length === 0) {
      throw new Error("lifted carrier tuple requires at least one argument");
    }
    if (items.length === 1) return items[0];
    const names = items.map(() => `__wm_lift_${nextLiftId++}`);
    function build(index, values) {
      const name = names[index];
      const value = varExpr(name, loc);
      const nextValues = [...values, value];
      const isLast = index === items.length - 1;
      const body = isLast ? tupleExpr(nextValues, loc) : build(index + 1, nextValues);
      // `carrier` is a long identifier; the lifted member extends its qualifiers.
      const member = { qualifiers: [...carrier.qualifiers, carrier.id], id: isLast ? "map" : "andThen" };
      return callExprAtSpan(
        longNode("Var", member, {}, loc),
        [items[index], liftedLambda(name, body, loc)],
        items[index].node?.span ?? span(loc),
      );
    }
    return build(0, []);
  }
}

Start = &{ nextNodeId = 0; nextLiftId = 0; return true; } _ decls:(_ d:TopPhrase { return d; })* _ EOF { return mod(decls, location()); }

TopPhrase
  = d:TopDecl _ ";" { return d; }
  / e:Expr _ ";" { return topExpression(e, location()); }

TopDecl = JsImportDecl / ImportDecl / ExportImportDecl / PrivateDecl / RecordDecl / TypeDecl / LetDecl

// `private` is contextual: only a declaration keyword after it makes it a modifier.
PrivateDecl
  = "private" __ decl:(LetDecl / TypeDecl / RecordDecl)
    { return { private: true, decl }; }

ImportDecl
  = "from" __ path:String __ "import" __ clause:ImportClause
    { return at({ kind: "ImportDecl", path: path.value, pathNode: path.node, clause }, location()); }

ExportImportDecl
  = "export" __ decl:ImportDecl
    { return { ...decl, exported: true }; }

ImportClause
  = "*" __ "as" __ alias:Name { return at({ kind: "Namespace", alias }, location()); }
  / "*" { return at({ kind: "All" }, location()); }
  / "{" _ specs:ImportSpecList? _ "}" { return at({ kind: "Named", specs: specs ?? [] }, location()); }

ImportSpecList = first:ImportSpec rest:(_ "," _ s:ImportSpec { return s; })* _ ","? { return [first, ...rest]; }
ImportSpec = name:Name alias:(_ "as" _ a:Name { return a; })? { return at({ name, alias }, location()); }

JsImportDecl
  = "from" __ target:JsTarget __ "import" __ typeOnly:("type" __)? clause:JsImportClause
    { return at({ kind: "JsImportDecl", target, clause, typeOnly: !!typeOnly }, location()); }

JsTarget
  = "js.global" _ "(" _ path:String _ ")"
    { return at({ kind: "JsGlobal", path: path.value }, location()); }
  / "js.global" !IdentPart
    { return at({ kind: "JsGlobalRoot" }, location()); }
  / "js.meta" !IdentPart
    { return at({ kind: "JsMeta" }, location()); }
  / "js.module" _ "(" _ specifier:String _ ")"
    { return at({ kind: "JsModule", specifier: specifier.value }, location()); }
  / "js.worker" _ "(" _ specifier:String _ ")"
    { return at({ kind: "JsWorker", specifier: specifier.value }, location()); }
  / "c.header" _ "(" _ header:String _ lib:(_ "," _ "lib" _ ":" _ l:String { return l.value; })? _ ")"
    { return at({ kind: "CHeader", header: header.value, lib }, location()); }
  / "c.lib" _ "(" _ name:String _ ")"
    { return at({ kind: "CLib", name: name.value }, location()); }
  / "js.host" _ "(" _ name:String _ ")"
    { return at({ kind: "JsHost", name: name.value }, location()); }

JsImportClause
  = unsafe:("unsafe" __)? clause:JsImportClauseBody
    { return at({ ...clause, unsafe: !!unsafe }, location()); }

JsImportClauseBody
  = "*" __ "as" __ alias:Name { return { kind: "Namespace", alias }; }
  / "{" _ specs:JsImportSpecList? _ "}" alias:(__ "as" __ a:Name { return a; })?
    { return { kind: "Named", specs: specs ?? [], alias }; }
  / "*" { return { kind: "Named", specs: [], all: true }; }

JsImportSpecList = first:JsImportSpec rest:(_ "," _ s:JsImportSpec { return s; })* _ ","? { return [first, ...rest]; }
JsImportSpec
  = name:MemberName alias:(_ "as" _ a:Name { return a; })? type:(_ ":" _ t:TypeExpr { return t; })?
    { return at({ name, alias, type }, location()); }

LetDecl
  = "let" __ rec:("rec" __)? first:LetBinding rest:(_ "and" __ b:LetBinding { return b; })*
    { return at({ kind: "LetDecl", exported: true, recursive: !!rec, bindings: [first, ...rest] }, location()); }

LetBinding
  = pattern:LetPattern _ ann:TypeAnn? _ "=" _ value:Expr
    { return at({ pattern, annotation: ann, value }, location()); }

LetPattern
  = "(" _ pattern:LetPattern _ annotation:TypeAnn _ ")"
    { return ascribedPattern(pattern, annotation, location()); }
  / Wildcard { return at({ kind: "PWildcard" }, location()); }
  / "void" { return at({ kind: "PVoid" }, location()); }
  / b:Bool { return at({ kind: "PBool", value: b.value }, location()); }
  / i:Int { return integerLiteral("PInt", i.value, i.exact, location()); }
  / c:Character { return at({ kind: "PChar", value: c.value }, location()); }
  / s:String { return at({ kind: "PString", value: s.value }, location()); }
  / RecordLetPattern
  / ListLetPattern
  / "(" _ first:LetPattern _ "," _ rest:LetPatternList? _ ")" { return at({ kind: "PTuple", items: [first, ...(rest ?? [])] }, location()); }
  / "Var" _ "(" _ name:Name _ ")" { return at({ kind: "PVar", name }, location()); }
  / c:LongConstructor _ "(" _ args:LetCtorPatternList? _ ")" { return longNode("PCtor", c, { args: args ?? [] }, location()); }
  / c:LongConstructor { return longNode("PCtor", c, { args: [] }, location()); }
  / name:Identifier { return at({ kind: "PVar", name }, location()); }

LetPatternList = first:LetPattern rest:(_ "," _ p:LetPattern { return p; })* _ ","? { return [first, ...rest]; }
LetCtorPattern
  = name:Identifier { return at({ kind: "PVar", name }, location()); }
  / !("Var" !IdentPart) p:LetPattern { return p; }
LetCtorPatternList = first:LetCtorPattern rest:(_ "," _ p:LetCtorPattern { return p; })* _ ","? { return [first, ...rest]; }

RecordDecl
  = "record" __ name:Constructor params:TypeParams? _ "=" _ "{" _ fields:RecordFieldDeclList? _ "}"
    { return at({ kind: "RecordDecl", exported: true, name, params: params ?? [], fields: fields ?? [] }, location()); }

RecordFieldDeclList = first:RecordFieldDecl rest:(_ "," _ f:RecordFieldDecl { return f; })* _ ","? { return [first, ...rest]; }
RecordFieldDecl = name:FieldName _ ":" _ type:TypeExpr { return at({ name, type }, location()); }

TypeDecl
  = "type" __ first:TypeBinding rest:(_ "and" __ binding:TypeBinding { return binding; })*
    { return { first, rest }; }

TypeBinding
  = name:Constructor params:TypeParams? _ "=" _ body:TypeDeclBody
    {
      return at({
        kind: "TypeDecl",
        exported: true,
        name,
        params: params ?? [],
        ctors: body.ctors,
        alias: body.alias,
        hasLeadingPipe: body.hasLeadingPipe,
      }, location());
    }

TypeDeclBody
  = hasLeadingPipe:("|" _ { return true; })? first:TypeExpr rest:(_ "|" _ t:TypeExpr { return t; })*
    {
      if (!hasLeadingPipe && rest.length === 0) {
        return { alias: first, ctors: [], hasLeadingPipe: false };
      }
      const members = [first, ...rest];
      return {
        alias: undefined,
        ctors: members.map(asCtor),
        hasLeadingPipe: !!hasLeadingPipe,
      };
    }

// All expression operands share the precedence ladder, including lambdas.
Expr = body:Binary { return body; }

IfExpr
  = "if" _ "(" _ cond:Expr _ ")" _ thenExpr:Block _ "else" _ elseExpr:Block
    { return at({ kind: "If", cond, thenExpr, elseExpr }, location()); }

MatchExpr
  = "match" _ "(" _ values:ArgList _ ")" _ "{" _ arms:MatchArmList _ "}"
    { return matchExpr(values, arms, location()); }

MatchFn
  = "match" _ "(" _ names:MatchFnParams _ ")" captureClause:CaptureClause? _ "=>" _ arms:("{" _ items:MatchArmList _ "}" { return items; } / items:BareMatchArmList { return items; })
    {
      const params = names;
      const value = names.length === 1
        ? at({ kind: "Var", name: names[0].pattern.name }, location())
        : at({ kind: "Tuple", items: names.map((param) => at({ kind: "Var", name: param.pattern.name }, location())) }, location());
      return at({ kind: "Lambda", params, directives: [], captureClause: captureClause ?? undefined, body: at({ kind: "Match", value, arms }, location()) }, location());
    }

AnonymousMatchFn
  = "match" _ "{" _ arms:MatchArmList _ "}"
    { return anonymousMatchFn(arms, location()); }
  / "match" _ !("(" _ MatchFnParams _ ")" CaptureClause? _ "=>") arms:BareMatchArmList
    { return anonymousMatchFn(arms, location()); }

MatchFnParams = first:MatchFnParam rest:(_ "," _ n:MatchFnParam { return n; })* _ ","? { return [first, ...rest]; }
MatchFnParam = name:Identifier ann:(_ value:TypeAnn { return value; })? {
  return at({ pattern: at({ kind: "PVar", name }, location()), annotation: ann ?? undefined }, location());
}

MatchArmList = first:MatchArm rest:(_ "," _ a:MatchArm { return a; })* _ ","? { return [first, ...rest]; }
BareMatchArmList = first:MatchArm rest:(_ "," _ a:MatchArm { return a; })* { return [first, ...rest]; }
MatchArm = pattern:Pattern _ "=>" _ body:(parsed:PipelineLambdaBlock { return parsed.body; } / PipelineExpression / Expr) {
  return at({ pattern: matchArmPattern(pattern, body), body }, location());
}

Lambda
  = params:ParamList returnAnnotation:LambdaReturnAnnotation? captureClause:CaptureClause? _ arrow:"=>" _ parsed:LambdaBody
    trailingReturnAnnotation:LambdaReturnAnnotation? {
      return at({
        kind: "Lambda",
        params,
        directives: parsed.directives,
        body: parsed.body,
        captureClause: captureClause ?? undefined,
        returnAnnotation: returnAnnotation ?? undefined,
        trailingReturnAnnotation: trailingReturnAnnotation ?? undefined,
      }, location());
    }
  / returnAnnotation:LambdaReturnAnnotation? captureClause:CaptureClause? _ arrow:"=>" _ parsed:BareLambdaBody
    trailingReturnAnnotation:LambdaReturnAnnotation? {
      return at({
        kind: "Lambda",
        params: pipelineLambdaParams(parsed.body),
        directives: parsed.directives,
        body: parsed.body,
        captureClause: captureClause ?? undefined,
        returnAnnotation: returnAnnotation ?? undefined,
        trailingReturnAnnotation: trailingReturnAnnotation ?? undefined,
      }, location());
    }


// Full binding patterns are available when parentheses delimit the whole lambda.
GroupedLambda
  = params:GroupedLambdaParams returnAnnotation:LambdaReturnAnnotation? captureClause:CaptureClause? _ arrow:"=>" _ parsed:LambdaBody
    trailingReturnAnnotation:LambdaReturnAnnotation? {
      return at({
        kind: "Lambda",
        params,
        directives: parsed.directives,
        body: parsed.body,
        captureClause: captureClause ?? undefined,
        returnAnnotation: returnAnnotation ?? undefined,
        trailingReturnAnnotation: trailingReturnAnnotation ?? undefined,
      }, location());
    }
  / returnAnnotation:LambdaReturnAnnotation? captureClause:CaptureClause? _ arrow:"=>" _ parsed:BareLambdaBody
    trailingReturnAnnotation:LambdaReturnAnnotation? {
      return at({
        kind: "Lambda",
        params: pipelineLambdaParams(parsed.body),
        directives: parsed.directives,
        body: parsed.body,
        captureClause: captureClause ?? undefined,
        returnAnnotation: returnAnnotation ?? undefined,
        trailingReturnAnnotation: trailingReturnAnnotation ?? undefined,
      }, location());
    }


GroupedLambdaParams = "(" _ ps:GroupedLambdaParamList? _ ")" { return ps ?? []; }
  / param:GroupedLambdaParam { return [param]; }
GroupedLambdaParamList = first:GroupedLambdaParam rest:(_ "," _ p:GroupedLambdaParam { return p; })* _ ","? { return [first, ...rest]; }
GroupedLambdaParam = pattern:LetPattern ann:(_ value:TypeAnn { return value; })? { return at({ pattern, annotation: ann }, location()); }

LambdaReturnAnnotation = _ ":" _ type:TypeExpr { return type; }

CaptureClause
  = _ "|" _ names:CaptureList? _ "|" {
      return at({ names: names ?? [] }, location());
    }

CaptureList
  = first:Identifier rest:(_ "," _ name:Identifier { return name; })* _ ","? {
      return [first, ...rest];
    }

// Bare lambdas may start a pipeline without spelling its input parameter.
BareLambdaBody = PipelineLambdaBlock / body:PipelineExpression { return { directives: [], body }; } / LambdaBody
PipelineLambdaBlock = "{" _ seq:PipelineBlockSeqBody _ "}" {
  return { directives: [], body: at({ kind: "Block", items: seq.items, result: seq.result }, location()) };
}
PipelineBlockSeqBody
  = first:PipelineExpression _ semi:SemiToken _ tail:BlockSeqBody {
      return { items: [first, ...tail.items], result: tail.result };
    }
  / result:PipelineExpression { return { items: [], result }; }
PipelineInput = !(!":>") { return at({ kind: "Var", name: `$wm_pipe_${nextPipelineId++}` }, location()); }
PipelineOperand = operand:PipelinePipe { return operand; }
PipelineExpression = left:PipelineOperand rest:(_ op:("||" / "&&" / "==" / "!=" / "<=" / ">=" / "<" / ">" / "++" / "+" / "-" / "*" / "/" / "%" / $("div" !IdentPart / "mod" !IdentPart)) _ right:BinaryOperand { return { op, right }; })*
  {
    const levels = [["||"], ["&&"], ["==", "!="], ["<=", ">=", "<", ">"], ["++", "+", "-"], ["*", "/", "%", "div", "mod"]];
    const fold = (level, head, items) => {
      if (level === levels.length) return head;
      const segments = [{ op: undefined, head, items: [] }];
      for (const item of items) {
        if (levels[level].includes(item.op)) segments.push({ op: item.op, head: item.right, items: [] });
        else segments.at(-1).items.push(item);
      }
      const folded = segments.map((segment) => ({ op: segment.op, value: fold(level + 1, segment.head, segment.items) }));
      return folded.slice(1).reduce((left, r) => atSpan({ kind: "Binary", op: r.op, left, right: r.value }, { ...left.node.span, end: r.value.node.span.end }), folded[0].value);
    };
    return fold(0, left, rest);
  }
PipelinePipe = left:PipelineInput rest:(_ ":>" _ right:(PipeConditional / PipeMember / Postfix) { return { right, loc: location() }; })+
  {
    return rest.reduce((left, segment) => {
      const right = segment.right;
      const exprSpan = spanFromStartToLoc(left.node, segment.loc);
      if (right.kind === "PipeConditional") {
        return atSpan({ kind: "If", cond: left, thenExpr: right.thenExpr, elseExpr: right.elseExpr }, exprSpan);
      }
      if (right.kind === "PipeMember") {
        return right.args === undefined
          ? atSpan({ kind: "FfiGet", receiver: left, path: right.path }, exprSpan)
          : atSpan({ kind: "FfiCall", receiver: left, path: right.path, args: right.args }, exprSpan);
      }
      if (right.kind === "Var" && right.name === "Panic" && !right.path?.qualifiers.length) {
        return atSpan({ kind: "Panic", message: left }, exprSpan);
      }
      return atSpan({ kind: "Pipe", left, right }, exprSpan);
    }, left);
  }

LambdaBody
  = LambdaBlock
  / body:Expr { return { directives: [], body }; }

LambdaBlock
  = "{" _ directives:(directive:Directive _ { return directive; })* seq:BlockSeqBody _ "}" {
      return {
        directives,
        body: at({ kind: "Block", items: seq.items, result: seq.result }, location()),
      };
    }

Directive
  = "@" name:Identifier _ SemiToken { return at({ name }, location()); }

// One flat chain: operators get their precedence when the chain is folded, as Standard ML's infix
// resolution does, so an operand doesn't descend a rule per precedence level.
Binary = left:BinaryOperand rest:(_ op:("||" / "&&" / "==" / "!=" / "<=" / ">=" / "<" / ">" / "++" / "+" / "-" / "*" / "/" / "%" / $("div" !IdentPart / "mod" !IdentPart)) _ right:BinaryOperand { return { op, right }; })*
  {
    const levels = [["||"], ["&&"], ["==", "!="], ["<=", ">=", "<", ">"], ["++", "+", "-"], ["*", "/", "%", "div", "mod"]];
    const fold = (level, head, items) => {
      if (level === levels.length) return head;
      const segments = [{ op: undefined, head, items: [] }];
      for (const item of items) {
        if (levels[level].includes(item.op)) segments.push({ op: item.op, head: item.right, items: [] });
        else segments.at(-1).items.push(item);
      }
      const folded = segments.map((segment) => ({ op: segment.op, value: fold(level + 1, segment.head, segment.items) }));
      return folded.slice(1).reduce((left, r) => atSpan({ kind: "Binary", op: r.op, left, right: r.value }, { ...left.node.span, end: r.value.node.span.end }), folded[0].value);
    };
    return fold(0, left, rest);
  }
BinaryOperand = operand:Unary { return operand; }

Unary = op:("!" / "-") _ value:Unary { return at({ kind: "Unary", op, value }, location()); } / Pipe
Pipe = left:Postfix rest:(_ ":>" _ right:(PipeConditional / PipeMember / Postfix) { return { right, loc: location() }; })*
  {
    return rest.reduce((left, segment) => {
      const right = segment.right;
      const exprSpan = spanFromStartToLoc(left.node, segment.loc);
      if (right.kind === "PipeConditional") {
        return atSpan({ kind: "If", cond: left, thenExpr: right.thenExpr, elseExpr: right.elseExpr }, exprSpan);
      }
      if (right.kind === "PipeMember") {
        return right.args === undefined
          ? atSpan({ kind: "FfiGet", receiver: left, path: right.path }, exprSpan)
          : atSpan({ kind: "FfiCall", receiver: left, path: right.path, args: right.args }, exprSpan);
      }
      if (right.kind === "Var" && right.name === "Panic" && !right.path?.qualifiers.length) {
        return atSpan({ kind: "Panic", message: left }, exprSpan);
      }
      return atSpan({ kind: "Pipe", left, right }, exprSpan);
    }, left);
  }
PipeConditional
  = "if" _ thenExpr:Block _ "else" _ elseExpr:Block
    { return { kind: "PipeConditional", thenExpr, elseExpr }; }
PipeMember = "." first:MemberName rest:("." n:MemberName { return n; })* call:(_ "(" _ args:ArgList? _ ")" { return args ?? []; })?
  { return { kind: "PipeMember", path: [first, ...rest], args: call ?? undefined }; }
Postfix = head:Primary tail:(ExplicitCall / SpaceCall / PostfixField)*
  annotation:(_ value:TypeAnn { return value; })?
  !("." MemberName)
  {
    const value = tail.reduce(
      (callee, item) => item.kind === "PostfixField"
        ? at({ kind: "PostfixField", receiver: callee, name: item.name }, location())
        : partialCall(callee, item.args, location()),
      head,
    );
    return annotation ? ascribedExpr(value, annotation, location()) : value;
  }
PostfixField = "." name:MemberName { return { kind: "PostfixField", name }; }
ExplicitCall = _ "(" _ args:CallArgList? _ ")" !(_ "=>") { return { kind: "Call", args: args ?? [] }; }
CallArgList = first:CallArg rest:(_ "," _ arg:CallArg { return arg; })* _ ","? { return [first, ...rest]; }
CallArg = ArgumentPlaceholder / Expr
ArgumentPlaceholder = "_" !IdentPart !(!(_ ("," / ")"))) { return at({ kind: "ArgumentPlaceholder" }, location()); }
SpaceCall = __ !("div" !IdentPart / "mod" !IdentPart) arg:SpaceArg { return { kind: "Call", args: [arg] }; }
SpaceArg = value:Primary { return value; }

Primary
  = IfExpr / MatchExpr / Lambda
  / Float / Int / Character / InterpolatedString / String / Bool / Void / hole:"?" { return at({ kind: "Panic", hole: true, message: { kind: "String", value: "typed hole" } }, location()); } / PanicExpr / CarrierLiftTupleExpr / LiftTupleExpr / WonExpr / JsonExpr / NamedRecordExpr / RecordExpr / ListExpr / ParenSeq / TupleOrGroup / Block / matched:(MatchFn / AnonymousMatchFn) !(!("(" / "-") SpaceArg) { return matched; } / v:LongName { return longNode("Var", v, {}, location()); }

// Native WON keeps the portable format's own trivia, tokens, and attachment rules.
WonExpr = "WON" !IdentPart _ (WonList / WonRecord)
WonValue = WonNull / WonAtomic / WonList / WonRecord
WonAtomic = WonBoolean / WonNumber / WonText / WonBlob / WonTag
WonList = "[" WonGap (WonValue (WonSeparator WonValue)*)? WonGap "]"
WonRecord = "{" WonGap (WonField (WonSeparator WonField)*)? WonGap "}"
WonField = (WonName / WonText) WonGap "=" WonGap WonValue
WonTag = !("null" !IdentPart / "true" !IdentPart / "false" !IdentPart) WonName WonAttributes? WonPayload?
WonAttributes = "<" WonGap WonField (WonSeparator WonField)* WonGap ">"
WonPayload = "(" WonGap WonAtomic WonGap ")" / WonList / WonRecord
WonNull = "null" !IdentPart
WonBoolean = ("true" / "false") !IdentPart
WonNumber = "-"? ("0" / [1-9][0-9]*) ("." [0-9]+)? ([eE] [+-]? [0-9]+)? ![A-Za-z0-9_.+-]
WonName = [A-Za-z_][A-Za-z0-9_]*
WonBlob = "x\"" ([0-9a-f][0-9a-f])* "\""
WonText = "\"" ("\\" (["\\nrt] / "x" [0-9a-f][0-9a-f]) / [^"\\\x00-\x1f\x7f])* "\""
WonGap = WonTrivia*
WonSeparator = WonTrivia+
WonTrivia = [ \t\r\n,] / "//" [^\r\n]* / WonComment
WonComment = "/*" (WonComment / !"*/" .)* "*/"

CarrierLiftTupleExpr = carrier:LongName _ "|" _ args:ArgList _ "|" { return carrierTupleLift(carrier, args, location()); }
LiftTupleExpr = "|" _ args:ArgList _ "|" { return taskTupleLift(args, location()); }

PanicExpr
  = "Panic" !IdentPart _ "(" _ message:Expr _ ")"
    { return at({ kind: "Panic", message }, location()); }
  / "Panic" !IdentPart __ message:SpaceArg
    { return at({ kind: "Panic", message }, location()); }

JsonExpr
  = "JSON" !IdentPart _ "{" _ fields:JsonObjectFieldList? _ "}"
    { return at({ kind: "JsonObject", fields: fields ?? [] }, location()); }
  / "JSON" !IdentPart _ "[" _ items:ArgList? _ "]"
    { return at({ kind: "JsonArray", items: items ?? [] }, location()); }

JsonObjectFieldList = first:JsonObjectField rest:(_ "," _ f:JsonObjectField { return f; })* _ ","? { return [first, ...rest]; }
JsonObjectField
  = key:FieldName _ ":" _ value:Expr { return jsonField(key, value, location()); }
  / key:String _ ":" _ value:Expr { return jsonField(key.value, value, location()); }

RecordExpr
  = "." _ "{" _ fields:RecordExprFieldList? _ "}"
    { return at({ kind: "Record", fields: fields ?? [] }, location()); }
NamedRecordExpr
  = target:(name:LongName { return longNode("TName", name, { args: [] }, location()); }) _ "{" _ fields:RecordExprFieldList? _ "}"
    { return at({ kind: "Record", target, fields: fields ?? [] }, location()); }
NestedRecordExpr
  = "{" _ fields:RecordExprFieldList? _ "}"
    { return at({ kind: "Record", fields: fields ?? [] }, location()); }
RecordExprFieldList = first:RecordExprField rest:(_ "," _ f:RecordExprField { return f; })* _ ","? { return [first, ...rest]; }
RecordExprField
  = ".." _ value:Expr { return recordSpread(value, location()); }
  / name:FieldName _ "=" _ value:(NestedRecordExpr / Expr) { return recordField(name, value, location()); }
  / name:Identifier { return recordField(name, at({ kind: "Var", name }, location()), location()); }

ListExpr
  = "[" _ "]" { return nilExpr(location()); }
  / "[" _ ".." _ tail:Expr _ "]" { return tail; }
  / "[" _ first:Expr rest:(_ "," _ e:Expr { return e; })* tail:(_ "," _ ".." _ t:Expr { return t; })? _ ","? _ "]"
    { return listExpr([first, ...rest], tail ?? undefined, location()); }

TupleOrGroup
  = "(" _ e:GroupedLambda _ ")" { return e; }
  / "(" _ first:Expr _ "," _ rest:ArgList? _ ")" { return at({ kind: "Tuple", items: [first, ...(rest ?? [])] }, location()); }
  / "(" _ e:Expr _ ")" { return e; }

ParenSeq = "(" _ seq:ParenSeqBody _ ")" { return at({ kind: "Block", items: seq.items, result: seq.result }, location()); }

Block
  = "{" _ seq:BlockSeqBody _ "}" {
      return at({ kind: "Block", items: seq.items, result: seq.result }, location());
    }

BlockSeqBody = entries:BlockSeqItem* result:Expr? {
  return { items: entries.map((entry) => entry.item), result: result ?? implicitVoid(entries, location()) };
}

BlockSeqItem
  = d:BlockDecl _ SemiToken _ { return { item: d }; }
  / e:Expr _ semi:SemiToken _ { return { item: e, terminatorSpan: semi }; }

BlockDecl = RecordDecl / TypeDecl / LetDecl

ParenSeqBody = entries:ParenSeqItem+ result:Expr? {
  return { items: entries.map((entry) => entry.item), result: result ?? implicitVoid(entries, location()) };
}

ParenSeqItem = e:Expr _ semi:SemiToken _ { return { item: e, terminatorSpan: semi }; }

SemiToken = ";" { return span(location()); }

Pattern
  = pattern:PatternCore annotation:(_ value:TypeAnn { return value; })?
    { return maybeAscribedPattern(pattern, annotation, location()); }
PatternCore
  = "=" _ "(" _ value:Expr _ ")" { return at({ kind: "PComputed", value }, location()); }
  / Wildcard { return at({ kind: "PWildcard" }, location()); }
  / "void" { return at({ kind: "PVoid" }, location()); }
  / b:Bool { return at({ kind: "PBool", value: b.value }, location()); }
  / i:Int { return integerLiteral("PInt", i.value, i.exact, location()); }
  / c:Character { return at({ kind: "PChar", value: c.value }, location()); }
  / s:String { return at({ kind: "PString", value: s.value }, location()); }
  / RecordPattern
  / ListPattern
  / "(" _ first:Pattern _ "," _ rest:PatternList? _ ")" { return at({ kind: "PTuple", items: [first, ...(rest ?? [])] }, location()); }
  / "(" _ pattern:Pattern _ ")" { return pattern; }
  / "Var" _ "(" _ name:Identifier _ ")" { return at({ kind: "PVar", name }, location()); }
  / c:LongConstructor _ "(" _ args:CtorPatternList? _ ")" { return longNode("PCtor", c, { args: args ?? [] }, location()); }
  / c:LongConstructor { return longNode("PCtor", c, { args: [] }, location()); }
  / v:LongName { return longNode("PPinned", v, {}, location()); }

ParamList = "(" _ ps:ParamListItems? _ ")" { return ps ?? []; }
  / param:Param { return [param]; }
Param = pattern:ParamPattern ann:(_ value:TypeAnn { return value; })? { return at({ pattern, annotation: ann }, location()); }
ParamPattern
  = "(" _ pattern:ParamPattern _ annotation:TypeAnn _ ")"
    { return ascribedPattern(pattern, annotation, location()); }
  / c:Character { return at({ kind: "PChar", value: c.value }, location()); }
  / Wildcard { return at({ kind: "PWildcard" }, location()); }
  / RecordParamPattern
  / ListParamPattern
  / "(" _ first:ParamPattern _ "," _ rest:ParamPatternList? _ ")" { return at({ kind: "PTuple", items: [first, ...(rest ?? [])] }, location()); }
  / v:Identifier { return at({ kind: "PVar", name: v }, location()); }
ParamListItems = first:Param rest:(_ "," _ p:Param { return p; })* _ ","? { return [first, ...rest]; }
ParamPatternList = first:ParamPattern rest:(_ "," _ p:ParamPattern { return p; })* _ ","? { return [first, ...rest]; }
PatternList = first:Pattern rest:(_ "," _ p:Pattern { return p; })* _ ","? { return [first, ...rest]; }
CtorPattern
  = RecordPattern
  / ListPattern
  / !("Var" !IdentPart) c:LongConstructor _ "(" _ args:CtorPatternList? _ ")" { return longNode("PCtor", c, { args: args ?? [] }, location()); }
  / !("Var" !IdentPart) c:LongConstructor { return longNode("PCtor", c, { args: [] }, location()); }
  / v:Identifier { return at({ kind: "PVar", name: v }, location()); }
  / !("Var" !IdentPart) p:Pattern { return p; }
CtorPatternList = first:CtorPattern rest:(_ "," _ p:CtorPattern { return p; })* _ ","? { return [first, ...rest]; }
ArgList = first:Expr rest:(_ "," _ e:Expr { return e; })* _ ","? { return [first, ...rest]; }
ListPattern
  = "[" _ "]" { return nilPattern(location()); }
  / "[" _ ".." _ tail:ListPatternItem _ "]" { return tail; }
  / "[" _ first:ListPatternItem rest:(_ "," _ p:ListPatternItem { return p; })* tail:(_ "," _ ".." _ t:ListPatternItem { return t; })? _ ","? _ "]"
    { return listPattern([first, ...rest], tail ?? undefined, location()); }
ListPatternItem
  = "Var" _ "(" _ name:Identifier _ ")" { return at({ kind: "PVar", name }, location()); }
  / RecordPattern
  / ListPattern
  / c:LongConstructor _ "(" _ args:CtorPatternList? _ ")" { return longNode("PCtor", c, { args: args ?? [] }, location()); }
  / c:LongConstructor { return longNode("PCtor", c, { args: [] }, location()); }
  / v:Identifier { return at({ kind: "PVar", name: v }, location()); }
  / p:Pattern { return p; }
ListLetPattern
  = "[" _ "]" { return nilPattern(location()); }
  / "[" _ ".." _ tail:LetPattern _ "]" { return tail; }
  / "[" _ first:LetPattern rest:(_ "," _ p:LetPattern { return p; })* tail:(_ "," _ ".." _ t:LetPattern { return t; })? _ ","? _ "]"
    { return listPattern([first, ...rest], tail ?? undefined, location()); }
ListParamPattern
  = "[" _ "]" { return nilPattern(location()); }
  / "[" _ ".." _ tail:ParamPattern _ "]" { return tail; }
  / "[" _ first:ParamPattern rest:(_ "," _ p:ParamPattern { return p; })* tail:(_ "," _ ".." _ t:ParamPattern { return t; })? _ ","? _ "]"
    { return listPattern([first, ...rest], tail ?? undefined, location()); }
RecordPattern
  = "." _ "{" _ fields:RecordPatternFieldList? _ "}"
    { return at({ kind: "PRecord", fields: fields ?? [] }, location()); }
RecordPatternFieldList = first:RecordPatternField rest:(_ "," _ f:RecordPatternField { return f; })* _ ","? { return [first, ...rest]; }
RecordPatternField
  = name:FieldName _ "=" _ pattern:Pattern { return recordPatternField(name, pattern, location()); }
  / name:Identifier { return recordPatternField(name, at({ kind: "PVar", name }, location()), location()); }
RecordLetPattern
  = "." _ "{" _ fields:RecordLetPatternFieldList? _ "}"
    { return at({ kind: "PRecord", fields: fields ?? [] }, location()); }
RecordLetPatternFieldList = first:RecordLetPatternField rest:(_ "," _ f:RecordLetPatternField { return f; })* _ ","? { return [first, ...rest]; }
RecordLetPatternField
  = name:FieldName _ "=" _ pattern:LetPattern { return recordPatternField(name, pattern, location()); }
  / name:Identifier { return recordPatternField(name, at({ kind: "PVar", name }, location()), location()); }
RecordParamPattern
  = "." _ "{" _ fields:RecordParamPatternFieldList? _ "}"
    { return at({ kind: "PRecord", fields: fields ?? [] }, location()); }
RecordParamPatternFieldList = first:RecordParamPatternField rest:(_ "," _ f:RecordParamPatternField { return f; })* _ ","? { return [first, ...rest]; }
RecordParamPatternField
  = name:FieldName _ "=" _ pattern:ParamPattern { return recordPatternField(name, pattern, location()); }
  / name:Identifier { return recordPatternField(name, at({ kind: "PVar", name }, location()), location()); }

TypeAnn = ":" _ t:TypeExpr { return t; }
TypeExpr = FnType
FnType = FunctionType / TypeAtom
FunctionType
  = ps:FnTypeDomain _ "->" _ r:TypeExpr
    { return at({ kind: "TFn", params: ps, result: r }, location()); }
FnTypeDomain
  = "(" _ first:TypeExpr _ "," _ rest:TypeList? _ ")" { return [first, ...(rest ?? [])]; }
  / t:TypeAtom { return [t]; }
GroupedFunctionType = "(" _ t:FunctionType _ ")" { return t; }
InlineRecordType
  = name:Constructor params:TypeParams? _ "{" _ fields:RecordFieldDeclList? _ "}"
    { return at({ kind: "TInlineRecord", name, params: params ?? [], fields: fields ?? [] }, location()); }

TypeAtom
  = InlineRecordType
  / "(" _ first:TypeExpr _ "," _ rest:TypeList? _ ")" { return at({ kind: "TTuple", items: [first, ...(rest ?? [])] }, location()); }
  / GroupedFunctionType
  / name:LongConstructor args:("<" _ xs:TypeList _ ">" { return xs; })? { return longNode("TName", name, { args: args ?? [] }, location()); }
  / name:Identifier { return at({ kind: "TVar", name }, location()); }
TypeList = first:TypeExpr rest:(_ "," _ t:TypeExpr { return t; })* _ ","? { return [first, ...rest]; }
TypeParams = "<" _ first:TypeParam rest:(_ "," _ t:TypeParam { return t; })* _ ","? _ ">" { return [first, ...rest]; }
TypeParam = name:(Identifier / Constructor) { return name; }

Float = n:$("-"? [0-9]+ ("." [0-9]+ ([eE] [+-]? [0-9]+)? / [eE] [+-]? [0-9]+)) !IdentPart !("." MemberName) { return at({ kind: "Float", value: Number(n) }, location()); }
Int
  = n:$("-"? "0x" [0-9a-fA-F]+) !IdentPart !("." MemberName) { return integerLiteral("Int", Number.parseInt(n), n, location()); }
  / n:$("-"? [0-9]+) !IdentPart !("." MemberName) { return integerLiteral("Int", Number(n), n, location()); }
String = MultilineString / QuotedString
InterpolatedString
  = "`" InterpolatedStringText? StringInterpolation
    (InterpolatedStringText? StringInterpolation)* InterpolatedStringText? "`"
StringInterpolation = "${" _ Expr _ "}"
InterpolatedStringText = InterpolatedChar+
InterpolatedChar
  = SharedEscape
  / "\\`"
  / "\\$"
  / !("`" / "\\" / "${") LiteralScalar
QuotedString = "\"" chars:QuotedChar* "\"" { return at({ kind: "String", value: chars.join("") }, location()); }
MultilineString = "`" chars:MultilineChar* "`" { return at({ kind: "String", value: chars.join("") }, location()); }
QuotedChar
  = SharedEscape
  / !("\"" / "\\" / LineTerminator) c:LiteralScalar { return c; }
MultilineChar
  = SharedEscape
  / "\\`" { return "`"; }
  / "\\$" { return "$"; }
  / !("`" / "\\" / "${") c:LiteralScalar { return c; }
SharedEscape = ScalarEscape / StringGap
StringGap = "\\" [ \t\r\n\u000b\u000c]+ "\\" { return ""; }
Character
  = "'" StringGap* value:CharacterChar StringGap* "'" { return at({ kind: "Char", value }, location()); }
CharacterChar = ScalarEscape / !("'" / "\\" / LineTerminator) c:LiteralScalar { return c; }
ScalarEscape
  = text:$("\\" (
      [abtnvfr"'\\]
    / "^" [\u0040-\u005f]
    / [0-9] [0-9] [0-9]
    / "u" !([dD] [89a-fA-F]) HexDigit HexDigit HexDigit HexDigit
    / "u{" !("0"* [dD] [89a-fA-F] HexDigit HexDigit "}")
        ("0" HexDigit HexDigit HexDigit HexDigit HexDigit
        / "10" HexDigit HexDigit HexDigit HexDigit
        / HexDigit HexDigit? HexDigit? HexDigit? HexDigit?) "}"
  )) { return decodeLiteralBody(text); }
HexDigit = [0-9a-fA-F]
LiteralScalar = text:$([\uD800-\uDBFF] [\uDC00-\uDFFF] / ![\uD800-\uDFFF] .) { return text; }
LineTerminator = "\r\n" / "\n" / "\r"
Bool = v:("true" / "false") !IdentPart { return at({ kind: "Bool", value: v === "true" }, location()); }
Void = "void" !IdentPart { return at({ kind: "Void" }, location()); }
Wildcard = "_" !IdentPart
Identifier = !Keyword name:$([a-z_] IdentPart*) { return name; }
Constructor = !Keyword name:$([A-Z] IdentPart*) { return name; }
Name = Constructor / Identifier
MemberName = name:$([a-zA-Z_] IdentPart*) { return name; }
FieldName = !Keyword name:MemberName { return name; }
LongName = first:Name rest:("." n:MemberName { return n; })* { return longId(first, rest); }
LongConstructor = first:Constructor rest:("." n:Constructor { return n; })* !"." { return longId(first, rest); }
IdentPart = [a-zA-Z0-9_']
Keyword = ("from" / "import" / "as" / "let" / "rec" / "and" / "type" / "if" / "else" / "match" / "true" / "false" / "void") !IdentPart
__ = (Whitespace / Comment)+
_ = (Whitespace / Comment)*
Whitespace = [ \t\r\n]
Comment = "--" [^\r\n]* / "//" [^\r\n]* / BlockComment
BlockComment = "/*" (BlockComment / !("/*" / "*/") .)* "*/"
EOF = !.
