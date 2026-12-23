/**
 * Copyright (c) 2015-present, Facebook, Inc.
 * All rights reserved.
 *
 * This source code is licensed under the BSD-style license found in the
 * LICENSE file in the root directory of this source tree.
 */

#import "FBDebugCommands.h"

#import <math.h>
#import <stdint.h>
#import <string.h>

#import "FBCommandStatus.h"
#import "FBMathUtils.h"
#import "FBResponsePayload.h"
#import "FBRouteRequest.h"
#import "FBScreen.h"
#import "FBScreenshot.h"
#import "FBSession.h"
#import "NSDictionary+FBUtf8SafeDictionary.h"
#import "RouteResponse.h"
#import "FBXMLGenerationOptions.h"
#import "XCUIApplication.h"
#import "XCUIApplication+FBHelpers.h"
#import "XCUIElement+FBUtilities.h"
#import "XCUIScreen.h"
#import "FBXPath.h"
#import "../Inspector/FBInspectorAssets.h"

#if TARGET_OS_IOS
#import "FBGestureCoordinateContext.h"
#import "FBRunLoopSpinner.h"
#import "XCUIApplication+FBTouchAction.h"
#import "XCUICoordinate.h"
#import "XCUIDevice.h"
#import "XCUIDevice+FBHelpers.h"
#import "XCUIElement.h"
#import "XCUIElement+FBTyping.h"
#endif

static NSString *const FBInspectorCacheControl = @"no-store";
static NSString *const FBInspectorContentSecurityPolicy =
  @"default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'";

@interface FBInspectorAssetPayload : NSObject <FBResponsePayload>
@property (nonatomic, copy, readonly) NSData *data;
@property (nonatomic, copy, readonly) NSString *contentType;
@property (nonatomic, copy, readonly, nullable) NSString *contentSecurityPolicy;
- (instancetype)initWithData:(NSData *)data
                 contentType:(NSString *)contentType
       contentSecurityPolicy:(nullable NSString *)contentSecurityPolicy;
@end

@implementation FBInspectorAssetPayload

- (instancetype)initWithData:(NSData *)data
                 contentType:(NSString *)contentType
       contentSecurityPolicy:(nullable NSString *)contentSecurityPolicy
{
  self = [super init];
  if (self) {
    _data = data.copy;
    _contentType = contentType.copy;
    _contentSecurityPolicy = contentSecurityPolicy.copy;
  }
  return self;
}

- (void)dispatchWithResponse:(RouteResponse *)response
{
  response.statusCode = kHTTPStatusCodeOK;
  [response setHeader:@"Content-Type" value:self.contentType];
  [response setHeader:@"Cache-Control" value:FBInspectorCacheControl];
  [response setHeader:@"X-Content-Type-Options" value:@"nosniff"];
  [response setHeader:@"Referrer-Policy" value:@"no-referrer"];
  if (nil != self.contentSecurityPolicy) {
    [response setHeader:@"Content-Security-Policy" value:self.contentSecurityPolicy];
  }
  [response respondWithData:self.data];
}

@end

@interface FBInspectorJSONPayload : NSObject <FBResponsePayload>
@property (nonatomic, copy, readonly) NSDictionary *dictionary;
- (instancetype)initWithDictionary:(NSDictionary *)dictionary;
@end

@implementation FBInspectorJSONPayload

- (instancetype)initWithDictionary:(NSDictionary *)dictionary
{
  self = [super init];
  if (self) {
    _dictionary = dictionary.copy;
  }
  return self;
}

- (void)dispatchWithResponse:(RouteResponse *)response
{
  NSData *jsonData = [NSJSONSerialization dataWithJSONObject:self.dictionary
                                                     options:(NSJSONWritingOptions)0
                                                       error:nil];
  if (nil == jsonData) {
    // Accessibility values occasionally contain unpaired UTF-16 surrogates.
    NSDictionary *safeDictionary = [self.dictionary fb_utf8SafeDictionary];
    jsonData = [NSJSONSerialization dataWithJSONObject:safeDictionary
                                               options:(NSJSONWritingOptions)0
                                                 error:nil];
  }
  response.statusCode = kHTTPStatusCodeOK;
  [response setHeader:@"Content-Type" value:@"application/json; charset=utf-8"];
  [response setHeader:@"Cache-Control" value:FBInspectorCacheControl];
  [response setHeader:@"X-Content-Type-Options" value:@"nosniff"];
  [response respondWithData:jsonData ?: [NSData data]];
}

@end

static id<FBResponsePayload> FBInspectorStaticAsset(NSString *source, NSString *contentType)
{
  NSData *data = [source dataUsingEncoding:NSUTF8StringEncoding] ?: [NSData data];
  return [[FBInspectorAssetPayload alloc] initWithData:data
                                           contentType:contentType
                                 contentSecurityPolicy:nil];
}

static id<FBResponsePayload> FBInspectorHTMLAsset(void)
{
  NSData *data = [FBInspectorHTML dataUsingEncoding:NSUTF8StringEncoding] ?: [NSData data];
  return [[FBInspectorAssetPayload alloc] initWithData:data
                                           contentType:@"text/html; charset=utf-8"
                                 contentSecurityPolicy:FBInspectorContentSecurityPolicy];
}

// The inspector always requests PNG. Reading the IHDR chunk avoids decoding a
// full-resolution Retina screenshot just to report its pixel dimensions.
static BOOL FBInspectorPNGImageSize(NSData *data, NSUInteger *width, NSUInteger *height)
{
  static const uint8_t pngSignature[8] = {0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a};
  if (data.length < 24 || 0 != memcmp(data.bytes, pngSignature, sizeof(pngSignature))) {
    return NO;
  }
  const uint8_t *bytes = data.bytes;
  uint32_t pixelWidth = ((uint32_t)bytes[16] << 24) | ((uint32_t)bytes[17] << 16)
    | ((uint32_t)bytes[18] << 8) | (uint32_t)bytes[19];
  uint32_t pixelHeight = ((uint32_t)bytes[20] << 24) | ((uint32_t)bytes[21] << 16)
    | ((uint32_t)bytes[22] << 8) | (uint32_t)bytes[23];
  if (0 == pixelWidth || 0 == pixelHeight) {
    return NO;
  }
  *width = (NSUInteger)pixelWidth;
  *height = (NSUInteger)pixelHeight;
  return YES;
}

static BOOL FBInspectorIsVisibleNode(NSDictionary *node)
{
  id flag = node[@"isVisible"];
  if (nil == flag || flag == NSNull.null) {
    return YES;
  }
  if ([flag isKindOfClass:NSNumber.class]) {
    return [flag boolValue];
  }
  if ([flag isKindOfClass:NSString.class]) {
    NSString *normalized = [[(NSString *)flag stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet] lowercaseString];
    return !([normalized isEqualToString:@"false"] || [normalized isEqualToString:@"0"]
      || [normalized isEqualToString:@"no"] || [normalized isEqualToString:@"off"]);
  }
  return YES;
}

static NSDictionary<NSString *, NSNumber *> *FBInspectorTreeStats(NSDictionary *tree)
{
  NSUInteger nodes = 0;
  NSUInteger visible = 0;
  NSUInteger maxDepth = 0;
  NSMutableArray<NSDictionary *> *pending = [NSMutableArray arrayWithObject:@{@"node": tree, @"depth": @1}];
  while (pending.count > 0) {
    NSDictionary *entry = pending.lastObject;
    [pending removeLastObject];
    NSDictionary *node = entry[@"node"];
    NSUInteger depth = [entry[@"depth"] unsignedIntegerValue];
    nodes++;
    maxDepth = MAX(maxDepth, depth);
    if (FBInspectorIsVisibleNode(node)) {
      visible++;
    }
    NSArray *children = [node[@"children"] isKindOfClass:NSArray.class] ? node[@"children"] : @[];
    for (NSDictionary *child in children.reverseObjectEnumerator) {
      if ([child isKindOfClass:NSDictionary.class]) {
        [pending addObject:@{@"node": child, @"depth": @(depth + 1)}];
      }
    }
  }
  return @{
    @"nodes": @(nodes),
    @"visible": @(visible),
    @"maxDepth": @(maxDepth),
  };
}

static NSData *FBInspectorCapturePNG(NSError **error)
{
  return [FBScreenshot takeInOriginalResolutionWithQuality:0 error:error];
}

static id<FBResponsePayload> FBInspectorScreenshotError(NSError *error)
{
  NSString *message = error.localizedDescription ?: @"Unable to capture the device screen";
  return FBResponseWithStatus([FBCommandStatus unableToCaptureScreenErrorWithMessage:message
                                                                           traceback:nil]);
}

static NSDictionary<NSString *, NSNumber *> *FBInspectorScreenMetrics(XCUIApplication *application,
                                                                    NSError **error)
{
  XCUIScreen *screen = [FBScreen currentScreenWithError:error];
  if (nil == screen) {
    return nil;
  }
  CGSize screenSize = CGSizeMake(CGRectGetWidth(screen.bounds) / screen.scale,
                                 CGRectGetHeight(screen.bounds) / screen.scale);
#if !TARGET_OS_TV && !TARGET_OS_WATCH
  UIInterfaceOrientation orientation = application.interfaceOrientation;
  // Some physical iPads expose landscape-native screen bounds while an app is
  // in portrait. Match /wda/screen so the inspector uses the same point space
  // as WDA element rects.
  if (UIInterfaceOrientationIsPortrait(orientation) && screenSize.width > screenSize.height) {
    screenSize = CGSizeMake(screenSize.height, screenSize.width);
  }
  screenSize = FBAdjustDimensionsForApplication(screenSize, orientation);
#endif
  return @{
    @"width": @(screenSize.width),
    @"height": @(screenSize.height),
    @"scale": @(screen.scale),
  };
}

#if TARGET_OS_IOS

static const NSUInteger FBInspectorMaxTextLength = 4096;
static const NSTimeInterval FBInspectorFocusTimeout = 2.0;
static const NSTimeInterval FBInspectorKeyboardTimeout = 2.0;
static NSString *const FBInspectorSupportedKeyNames =
  @"home, volume_up (volumeup), volume_down (volumedown), action, camera, lock (power), unlock, enter (return), delete (del, backspace), tab, escape";

static XCUIApplication *FBInspectorTargetApplication(void)
{
  FBSession *session = FBSession.activeSession;
  return session.activeApplication ?: XCUIApplication.fb_activeApplication;
}

static id<FBResponsePayload> FBInspectorInvalidArgument(NSString *message)
{
  return FBResponseWithStatus([FBCommandStatus invalidArgumentErrorWithMessage:message traceback:nil]);
}

static id<FBResponsePayload> FBInspectorElementStateError(NSString *message)
{
  return FBResponseWithStatus([FBCommandStatus invalidElementStateErrorWithMessage:message traceback:nil]);
}

static id<FBResponsePayload> FBInspectorUnknownError(NSString *fallbackMessage, NSError *error)
{
  NSString *message = error.localizedDescription;
  if (message.length == 0) {
    message = fallbackMessage;
  }
  return FBResponseWithStatus([FBCommandStatus unknownErrorWithMessage:message traceback:nil]);
}

static BOOL FBInspectorReadFiniteNumber(id value, double *number)
{
  if (![value isKindOfClass:NSNumber.class]
      || CFGetTypeID((__bridge CFTypeRef)value) == CFBooleanGetTypeID()) {
    return NO;
  }
  double result = [value doubleValue];
  if (!isfinite(result)) {
    return NO;
  }
  if (NULL != number) {
    *number = result;
  }
  return YES;
}

static BOOL FBInspectorReadScreenSize(XCUIApplication *application, CGSize *size, NSError **error)
{
  NSDictionary<NSString *, NSNumber *> *metrics = FBInspectorScreenMetrics(application, error);
  if (nil == metrics) {
    return NO;
  }
  double width = [metrics[@"width"] doubleValue];
  double height = [metrics[@"height"] doubleValue];
  if (!isfinite(width) || !isfinite(height) || width <= 0 || height <= 0) {
    if (NULL != error) {
      *error = [NSError errorWithDomain:@"FBInspectorActionErrorDomain"
                                   code:1
                               userInfo:@{NSLocalizedDescriptionKey: @"Unable to determine the current screen size"}];
    }
    return NO;
  }
  *size = CGSizeMake((CGFloat)width, (CGFloat)height);
  return YES;
}

static NSString *FBInspectorValidatePoint(NSDictionary *arguments,
                                          NSString *xKey,
                                          NSString *yKey,
                                          CGSize screenSize,
                                          CGPoint *point)
{
  id xValue = arguments[xKey];
  id yValue = arguments[yKey];
  if (nil == xValue || nil == yValue) {
    return [NSString stringWithFormat:@"Both '%@' and '%@' are required", xKey, yKey];
  }
  double x = 0;
  double y = 0;
  if (!FBInspectorReadFiniteNumber(xValue, &x)) {
    return [NSString stringWithFormat:@"'%@' must be a finite number", xKey];
  }
  if (!FBInspectorReadFiniteNumber(yValue, &y)) {
    return [NSString stringWithFormat:@"'%@' must be a finite number", yKey];
  }
  if (x < 0 || y < 0 || x > screenSize.width || y > screenSize.height) {
    return [NSString stringWithFormat:@"The point (%@, %@) is outside the screen bounds (0..%@, 0..%@)",
            @(x), @(y), @(screenSize.width), @(screenSize.height)];
  }
  *point = CGPointMake((CGFloat)x, (CGFloat)y);
  return nil;
}

static BOOL FBInspectorResolveCoordinates(XCUIApplication *application,
                                           NSArray<NSValue *> *points,
                                           NSArray<XCUICoordinate *> **coordinates,
                                           NSError **error)
{
  // Snapshot rects are absolute logical screen points. The single-display context path
  // (FBCoordinateWithAnchorOffset) treats offsets as relative to the application frame,
  // so convert absolute points to application-relative offsets there. The multi-display
  // path (FBCoordinateInWindow) expects absolute display points and subtracts the window
  // frame origin itself, so pass x/y through unchanged in that case.
  FBGestureCoordinateContext *context = [FBGestureCoordinateContext contextWithDisplayRequired:YES error:error];
  if (nil == context) {
    return NO;
  }
  CGRect frame = [context windowFrameForApplication:application error:error];
  if (CGRectIsNull(frame) || CGRectIsInfinite(frame) || CGRectIsEmpty(frame)
      || !isfinite(frame.origin.x) || !isfinite(frame.origin.y)
      || !isfinite(frame.size.width) || !isfinite(frame.size.height)) {
    if (NULL != error && nil == *error) {
      *error = [NSError errorWithDomain:@"FBInspectorActionErrorDomain"
                                   code:2
                               userInfo:@{NSLocalizedDescriptionKey: @"Unable to resolve the active application's screen frame"}];
    }
    return NO;
  }
  NSMutableArray<XCUICoordinate *> *result = [NSMutableArray arrayWithCapacity:points.count];
  for (NSValue *value in points) {
    CGPoint point = value.CGPointValue;
    CGVector offset = CGVectorMake(point.x, point.y);
    if (!context.usesWindowCoordinates) {
      offset = CGVectorMake(point.x - CGRectGetMinX(frame), point.y - CGRectGetMinY(frame));
    }
    XCUICoordinate *coordinate = [context coordinateWithApplication:application offset:offset error:error];
    if (nil == coordinate) {
      return NO;
    }
    [result addObject:coordinate];
  }
  if (NULL != coordinates) {
    *coordinates = result.copy;
  }
  return YES;
}

static NSString *FBInspectorNormalizedKey(NSString *key)
{
  NSMutableCharacterSet *separators = [[NSCharacterSet whitespaceAndNewlineCharacterSet] mutableCopy];
  [separators addCharactersInString:@"_-"];
  return [[key.lowercaseString componentsSeparatedByCharactersInSet:separators] componentsJoinedByString:@""];
}

static NSString *FBInspectorKeyText(unichar codeUnit)
{
  return [NSString stringWithCharacters:&codeUnit length:1];
}

#endif

@implementation FBDebugCommands

#pragma mark - <FBCommandHandler>

+ (NSArray *)routes
{
  return
  @[
    [[FBRoute GET:@"/source"] respondWithTarget:self action:@selector(handleGetSourceCommand:)],
    [[FBRoute GET:@"/source"].withoutSession respondWithTarget:self action:@selector(handleGetSourceCommand:)],
    [[FBRoute GET:@"/wda/accessibleSource"] respondWithTarget:self action:@selector(handleGetAccessibleSourceCommand:)],
    [[FBRoute GET:@"/wda/accessibleSource"].withoutSession respondWithTarget:self action:@selector(handleGetAccessibleSourceCommand:)],
    [[FBRoute GET:@"/inspector"].withoutSession.standalone respondWithBlock:^id<FBResponsePayload>(FBRouteRequest *request) {
      return FBInspectorHTMLAsset();
    }],
    [[FBRoute GET:@"/inspector/inspector.css"].withoutSession.standalone respondWithBlock:^id<FBResponsePayload>(FBRouteRequest *request) {
      return FBInspectorStaticAsset(FBInspectorCSS, @"text/css; charset=utf-8");
    }],
    [[FBRoute GET:@"/inspector/inspector.js"].withoutSession.standalone respondWithBlock:^id<FBResponsePayload>(FBRouteRequest *request) {
      return FBInspectorStaticAsset(FBInspectorJS, @"text/javascript; charset=utf-8");
    }],
    // Tree snapshots stay on WDA's shared route queue so they cannot race an
    // Appium command that is mutating the UI. Static assets and screenshots
    // remain standalone so the page itself never queues behind automation.
    [[FBRoute GET:@"/inspector/api/snapshot"].withoutSession respondWithTarget:self action:@selector(handleGetInspectorSnapshot:)],
    [[FBRoute GET:@"/inspector/api/screenshot.png"].withoutSession.standalone respondWithTarget:self action:@selector(handleGetInspectorScreenshot:)],
#if TARGET_OS_IOS
    // Action routes intentionally stay on the shared route queue (no `.standalone`) so
    // they are serialized with WebDriver commands and inspector snapshots.
    [[FBRoute POST:@"/inspector/api/tap"].withoutSession respondWithTarget:self action:@selector(handleInspectorTap:)],
    [[FBRoute POST:@"/inspector/api/longPress"].withoutSession respondWithTarget:self action:@selector(handleInspectorLongPress:)],
    [[FBRoute POST:@"/inspector/api/swipe"].withoutSession respondWithTarget:self action:@selector(handleInspectorSwipe:)],
    [[FBRoute POST:@"/inspector/api/text"].withoutSession respondWithTarget:self action:@selector(handleInspectorText:)],
    [[FBRoute POST:@"/inspector/api/key"].withoutSession respondWithTarget:self action:@selector(handleInspectorKey:)],
#endif
    // FBRoute drops trailing slashes while composing session-scoped paths, so a literal
    // "/inspector/" registration collapses onto "/inspector". Match the trailing-slash alias
    // with a wildcard, after all asset/API routes, and serve HTML only for the empty wildcard.
    [[FBRoute GET:@"/inspector/*"].withoutSession.standalone respondWithBlock:^id<FBResponsePayload>(FBRouteRequest *request) {
      if (![request.URL.path isEqualToString:@"/inspector/"]) {
        return FBResponseWithStatus([FBCommandStatus unknownCommandErrorWithMessage:nil traceback:nil]);
      }
      return FBInspectorHTMLAsset();
    }],
  ];
}


#pragma mark - Commands

static NSString *const SOURCE_FORMAT_XML = @"xml";
static NSString *const SOURCE_FORMAT_JSON = @"json";
static NSString *const SOURCE_FORMAT_DESCRIPTION = @"description";

+ (id<FBResponsePayload>)handleGetSourceCommand:(FBRouteRequest *)request
{
  // This method might be called without session
  XCUIApplication *application = request.session.activeApplication ?: XCUIApplication.fb_activeApplication;
  NSString *sourceType = request.parameters[@"format"] ?: SOURCE_FORMAT_XML;
  NSString *sourceScope = request.parameters[@"scope"];
  id result;
  if ([sourceType caseInsensitiveCompare:SOURCE_FORMAT_XML] == NSOrderedSame) {
    NSArray<NSString *> *excludedAttributes = nil == request.parameters[@"excluded_attributes"]
      ? nil
      : [request.parameters[@"excluded_attributes"] componentsSeparatedByString:@","];
    result = [application fb_xmlRepresentationWithOptions:
        [[[FBXMLGenerationOptions new]
          withExcludedAttributes:excludedAttributes]
         withScope:sourceScope]];
  } else if ([sourceType caseInsensitiveCompare:SOURCE_FORMAT_JSON] == NSOrderedSame) {
    NSString *excludedAttributesString = request.parameters[@"excluded_attributes"];
    NSSet<NSString *> *excludedAttributes = (excludedAttributesString == nil)
          ? nil
          : [NSSet setWithArray:[excludedAttributesString componentsSeparatedByString:@","]];

    result = [application fb_tree:excludedAttributes];
  } else if ([sourceType caseInsensitiveCompare:SOURCE_FORMAT_DESCRIPTION] == NSOrderedSame) {
    result = application.fb_descriptionRepresentation;
  } else {
    return FBResponseWithStatus([FBCommandStatus invalidArgumentErrorWithMessage:[NSString stringWithFormat:@"Unknown source format '%@'. Only %@ source formats are supported.",
                                                                                  sourceType, @[SOURCE_FORMAT_XML, SOURCE_FORMAT_JSON, SOURCE_FORMAT_DESCRIPTION]] traceback:nil]);
  }
  if (nil == result) {
    return FBResponseWithUnknownErrorFormat(@"Cannot get '%@' source of the current application", sourceType);
  }
  return FBResponseWithObject(result);
}

+ (id<FBResponsePayload>)handleGetAccessibleSourceCommand:(FBRouteRequest *)request
{
  // This method might be called without session
  XCUIApplication *application = request.session.activeApplication ?: XCUIApplication.fb_activeApplication;
  return FBResponseWithObject(application.fb_accessibilityTree ?: @{});
}

#pragma mark - Inspector

+ (id<FBResponsePayload>)handleGetInspectorSnapshot:(FBRouteRequest *)request
{
  FBSession *session = FBSession.activeSession;
  XCUIApplication *application = session.activeApplication ?: XCUIApplication.fb_activeApplication;
  // Inspector-only fast path: accessible nodes keep the exact wdVisible value,
  // non-accessible structural nodes use cheap snapshot-derived visibility.
  // `/source` intentionally keeps using `fb_tree` unchanged.
  NSDictionary *tree = [application fb_inspectorTree];
  if (nil == tree) {
    return FBResponseWithUnknownErrorFormat(@"Unable to read the accessibility tree of the active application");
  }

  NSError *screenError = nil;
  NSDictionary<NSString *, NSNumber *> *screen = FBInspectorScreenMetrics(application, &screenError);
  if (nil == screen) {
    return FBResponseWithStatus([FBCommandStatus unableToCaptureScreenErrorWithMessage:
      screenError.localizedDescription ?: @"Unable to read the current screen"
                                                                           traceback:nil]);
  }

  NSError *screenshotError = nil;
  NSData *screenshotData = FBInspectorCapturePNG(&screenshotError);
  if (nil == screenshotData) {
    return FBInspectorScreenshotError(screenshotError);
  }
  NSUInteger pixelWidth = 0;
  NSUInteger pixelHeight = 0;
  if (!FBInspectorPNGImageSize(screenshotData, &pixelWidth, &pixelHeight)) {
    return FBResponseWithUnknownErrorFormat(@"The device returned an invalid PNG screenshot");
  }

  NSDate *now = [NSDate date];
  NSISO8601DateFormatter *formatter = [NSISO8601DateFormatter new];
  NSString *appIdentifier = application.identifier ?: @"unknown";
  id treeLabel = tree[@"label"];
  NSString *appDisplayName = [treeLabel isKindOfClass:NSString.class] && [treeLabel length] > 0
    ? (NSString *)treeLabel
    : appIdentifier;
  NSDictionary *snapshot = @{
    @"ok": @YES,
    @"version": @1,
    @"generatedAt": [formatter stringFromDate:now],
    @"generatedAtMs": @((int64_t)llround(now.timeIntervalSince1970 * 1000.0)),
    @"sessionId": session.identifier ?: NSNull.null,
    @"application": @{
      @"name": appDisplayName,
      @"bundleId": application.bundleID ?: NSNull.null,
      @"pid": @(application.processID),
    },
    @"screen": screen,
    @"screenshot": @{
      @"mimeType": @"image/png",
      @"width": @(pixelWidth),
      @"height": @(pixelHeight),
      @"base64": [screenshotData base64EncodedStringWithOptions:(NSDataBase64EncodingOptions)0],
    },
    @"tree": tree,
    @"stats": FBInspectorTreeStats(tree),
  };
  return [[FBInspectorJSONPayload alloc] initWithDictionary:snapshot];
}

+ (id<FBResponsePayload>)handleGetInspectorScreenshot:(FBRouteRequest *)request
{
  NSError *error = nil;
  NSData *screenshotData = FBInspectorCapturePNG(&error);
  if (nil == screenshotData) {
    return FBInspectorScreenshotError(error);
  }
  return [[FBInspectorAssetPayload alloc] initWithData:screenshotData
                                           contentType:@"image/png"
                                 contentSecurityPolicy:nil];
}

#if TARGET_OS_IOS

#pragma mark - Inspector actions

+ (id<FBResponsePayload>)handleInspectorTap:(FBRouteRequest *)request
{
  if (![request.arguments isKindOfClass:NSDictionary.class]) {
    return FBInspectorInvalidArgument(@"The request body must be a JSON object");
  }
  NSDictionary *arguments = request.arguments;
  XCUIApplication *application = FBInspectorTargetApplication();
  if (nil == application) {
    return FBInspectorUnknownError(@"Unable to determine the active application", nil);
  }
  NSError *error = nil;
  CGSize screenSize = CGSizeZero;
  if (!FBInspectorReadScreenSize(application, &screenSize, &error)) {
    return FBResponseWithStatus([FBCommandStatus unableToCaptureScreenErrorWithMessage:
      error.localizedDescription ?: @"Unable to read the current screen" traceback:nil]);
  }
  CGPoint point = CGPointZero;
  NSString *validationError = FBInspectorValidatePoint(arguments, @"x", @"y", screenSize, &point);
  if (nil != validationError) {
    return FBInspectorInvalidArgument(validationError);
  }
  NSArray<XCUICoordinate *> *coordinates = nil;
  if (!FBInspectorResolveCoordinates(application, @[[NSValue valueWithCGPoint:point]], &coordinates, &error)) {
    return FBInspectorElementStateError(error.localizedDescription ?: @"Unable to resolve the tap coordinate");
  }
  [coordinates.firstObject tap];
  return [[FBInspectorJSONPayload alloc] initWithDictionary:@{
    @"ok": @YES,
    @"action": @"tap",
    @"x": @(point.x),
    @"y": @(point.y),
  }];
}

+ (id<FBResponsePayload>)handleInspectorLongPress:(FBRouteRequest *)request
{
  if (![request.arguments isKindOfClass:NSDictionary.class]) {
    return FBInspectorInvalidArgument(@"The request body must be a JSON object");
  }
  NSDictionary *arguments = request.arguments;
  double duration = 0.6;
  id durationValue = arguments[@"duration"];
  if (nil != durationValue) {
    double requestedDuration = 0;
    if (!FBInspectorReadFiniteNumber(durationValue, &requestedDuration)
        || requestedDuration < 0.1 || requestedDuration > 10.0) {
      return FBInspectorInvalidArgument(@"'duration' must be a finite number between 0.1 and 10 seconds");
    }
    duration = requestedDuration;
  }
  XCUIApplication *application = FBInspectorTargetApplication();
  if (nil == application) {
    return FBInspectorUnknownError(@"Unable to determine the active application", nil);
  }
  NSError *error = nil;
  CGSize screenSize = CGSizeZero;
  if (!FBInspectorReadScreenSize(application, &screenSize, &error)) {
    return FBResponseWithStatus([FBCommandStatus unableToCaptureScreenErrorWithMessage:
      error.localizedDescription ?: @"Unable to read the current screen" traceback:nil]);
  }
  CGPoint point = CGPointZero;
  NSString *validationError = FBInspectorValidatePoint(arguments, @"x", @"y", screenSize, &point);
  if (nil != validationError) {
    return FBInspectorInvalidArgument(validationError);
  }
  NSArray<XCUICoordinate *> *coordinates = nil;
  if (!FBInspectorResolveCoordinates(application, @[[NSValue valueWithCGPoint:point]], &coordinates, &error)) {
    return FBInspectorElementStateError(error.localizedDescription ?: @"Unable to resolve the long press coordinate");
  }
  [coordinates.firstObject pressForDuration:duration];
  return [[FBInspectorJSONPayload alloc] initWithDictionary:@{
    @"ok": @YES,
    @"action": @"longPress",
    @"x": @(point.x),
    @"y": @(point.y),
    @"duration": @(duration),
  }];
}

+ (id<FBResponsePayload>)handleInspectorSwipe:(FBRouteRequest *)request
{
  if (![request.arguments isKindOfClass:NSDictionary.class]) {
    return FBInspectorInvalidArgument(@"The request body must be a JSON object");
  }
  NSDictionary *arguments = request.arguments;
  XCUIApplication *application = FBInspectorTargetApplication();
  if (nil == application) {
    return FBInspectorUnknownError(@"Unable to determine the active application", nil);
  }
  NSError *error = nil;
  CGSize screenSize = CGSizeZero;
  if (!FBInspectorReadScreenSize(application, &screenSize, &error)) {
    return FBResponseWithStatus([FBCommandStatus unableToCaptureScreenErrorWithMessage:
      error.localizedDescription ?: @"Unable to read the current screen" traceback:nil]);
  }
  CGPoint fromPoint = CGPointZero;
  CGPoint toPoint = CGPointZero;
  NSString *validationError = FBInspectorValidatePoint(arguments, @"fromX", @"fromY", screenSize, &fromPoint);
  if (nil == validationError) {
    validationError = FBInspectorValidatePoint(arguments, @"toX", @"toY", screenSize, &toPoint);
  }
  if (nil != validationError) {
    return FBInspectorInvalidArgument(validationError);
  }
  double distance = hypot(toPoint.x - fromPoint.x, toPoint.y - fromPoint.y);
  if (!isfinite(distance) || distance < 1.0) {
    return FBInspectorInvalidArgument(@"The swipe start and end points must be at least 1 point apart");
  }
  double duration = 0;
  id durationValue = arguments[@"duration"];
  if (nil == durationValue) {
    duration = MIN(MAX(distance / 600.0, 0.2), 1.2);
  } else if (!FBInspectorReadFiniteNumber(durationValue, &duration) || duration < 0.05 || duration > 10.0) {
    return FBInspectorInvalidArgument(@"'duration' must be a finite number between 0.05 and 10 seconds");
  }
  // Keep the initial press short, timing the drag itself to take the effective duration.
  NSTimeInterval pressDuration = MIN(0.02, duration / 4.0);
  double velocity = distance / duration;
  if (!isfinite(velocity) || velocity <= 0) {
    return FBInspectorInvalidArgument(@"Unable to compute a valid swipe velocity for these coordinates and duration");
  }
  NSArray<XCUICoordinate *> *coordinates = nil;
  if (!FBInspectorResolveCoordinates(application,
                                     @[[NSValue valueWithCGPoint:fromPoint], [NSValue valueWithCGPoint:toPoint]],
                                     &coordinates,
                                     &error)) {
    return FBInspectorElementStateError(error.localizedDescription ?: @"Unable to resolve the swipe coordinates");
  }
  if (![application fb_pressAtCoordinate:coordinates[0]
                             forDuration:pressDuration
                    thenDragToCoordinate:coordinates[1]
                            withVelocity:(XCUIGestureVelocity)velocity
                     thenHoldForDuration:0
                                   error:&error]) {
    return FBInspectorElementStateError(error.localizedDescription ?: @"Unable to perform the swipe gesture");
  }
  return [[FBInspectorJSONPayload alloc] initWithDictionary:@{
    @"ok": @YES,
    @"action": @"swipe",
    @"fromX": @(fromPoint.x),
    @"fromY": @(fromPoint.y),
    @"toX": @(toPoint.x),
    @"toY": @(toPoint.y),
    @"duration": @(duration),
  }];
}

+ (id<FBResponsePayload>)handleInspectorText:(FBRouteRequest *)request
{
  if (![request.arguments isKindOfClass:NSDictionary.class]) {
    return FBInspectorInvalidArgument(@"The request body must be a JSON object");
  }
  NSDictionary *arguments = request.arguments;
  id textValue = arguments[@"text"];
  if (![textValue isKindOfClass:NSString.class]) {
    return FBInspectorInvalidArgument(@"'text' must be a string");
  }
  NSString *text = (NSString *)textValue;
  if (text.length > FBInspectorMaxTextLength) {
    return FBInspectorInvalidArgument([NSString stringWithFormat:@"'text' must not exceed %lu UTF-16 code units",
                                       (unsigned long)FBInspectorMaxTextLength]);
  }
  BOOL shouldClear = NO;
  id clearValue = arguments[@"clear"];
  if (nil != clearValue) {
    if (![clearValue isKindOfClass:NSNumber.class]
        || CFGetTypeID((__bridge CFTypeRef)clearValue) != CFBooleanGetTypeID()) {
      return FBInspectorInvalidArgument(@"'clear' must be a boolean");
    }
    shouldClear = [clearValue boolValue];
  }
  if (0 == text.length && !shouldClear) {
    return FBInspectorInvalidArgument(@"'text' must not be empty unless 'clear' is true");
  }
  id xValue = arguments[@"x"];
  id yValue = arguments[@"y"];
  BOOL targeted = nil != xValue || nil != yValue;
  if ((nil != xValue) != (nil != yValue)) {
    return FBInspectorInvalidArgument(@"'x' and 'y' must be provided together, or both omitted");
  }
  XCUIApplication *application = FBInspectorTargetApplication();
  if (nil == application) {
    return FBInspectorUnknownError(@"Unable to determine the active application", nil);
  }
  NSError *error = nil;
  CGPoint targetPoint = CGPointZero;
  if (targeted) {
    CGSize screenSize = CGSizeZero;
    if (!FBInspectorReadScreenSize(application, &screenSize, &error)) {
      return FBResponseWithStatus([FBCommandStatus unableToCaptureScreenErrorWithMessage:
        error.localizedDescription ?: @"Unable to read the current screen" traceback:nil]);
    }
    NSString *validationError = FBInspectorValidatePoint(arguments, @"x", @"y", screenSize, &targetPoint);
    if (nil != validationError) {
      return FBInspectorInvalidArgument(validationError);
    }
  }
  XCUIElement *activeElement = nil;
  if (targeted) {
    NSArray<XCUICoordinate *> *coordinates = nil;
    if (!FBInspectorResolveCoordinates(application, @[[NSValue valueWithCGPoint:targetPoint]], &coordinates, &error)) {
      return FBInspectorElementStateError(error.localizedDescription ?: @"Unable to resolve the tap coordinate");
    }
    [coordinates.firstObject tap];
    activeElement = [[[[FBRunLoopSpinner new] timeout:FBInspectorFocusTimeout]
                      timeoutErrorMessage:@"No focused editable text field was found. Tap a text field first."]
                     spinUntilNotNil:^id{
                       return application.fb_activeElement;
                     } error:&error];
  } else {
    activeElement = application.fb_activeElement;
  }
  if (nil == activeElement) {
    return FBInspectorElementStateError(@"No focused editable text field was found. Tap a text field first.");
  }
  // Best effort: hardware keyboards and some simulator setups never expose a hittable
  // software key, so a timeout here must not abort typing into the focused field.
  FBWaitForHittableKey(application, FBInspectorKeyboardTimeout);
  error = nil;
  if (shouldClear && 0 == text.length) {
    if (![activeElement fb_clearTextWithError:&error]) {
      return FBInspectorElementStateError(error.localizedDescription ?: @"Unable to clear the focused text field");
    }
  } else if (![activeElement fb_typeText:text shouldClear:shouldClear error:&error]) {
    return FBInspectorElementStateError(error.localizedDescription ?: @"Unable to type text into the focused text field");
  }
  return [[FBInspectorJSONPayload alloc] initWithDictionary:@{
    @"ok": @YES,
    @"action": @"text",
    @"textLength": @(text.length),
    @"clear": @(shouldClear),
    @"targeted": @(targeted),
  }];
}

+ (id<FBResponsePayload>)handleInspectorKey:(FBRouteRequest *)request
{
  if (![request.arguments isKindOfClass:NSDictionary.class]) {
    return FBInspectorInvalidArgument(@"The request body must be a JSON object");
  }
  NSDictionary *arguments = request.arguments;
  id keyValue = arguments[@"key"];
  if (![keyValue isKindOfClass:NSString.class]) {
    return FBInspectorInvalidArgument([NSString stringWithFormat:@"'key' must be a string. Supported keys: %@",
                                       FBInspectorSupportedKeyNames]);
  }
  NSString *rawKey = (NSString *)keyValue;
  if (rawKey.length > 64) {
    return FBInspectorInvalidArgument([NSString stringWithFormat:@"Unsupported key. Supported keys: %@",
                                       FBInspectorSupportedKeyNames]);
  }
  NSString *normalized = FBInspectorNormalizedKey(rawKey);
  NSString *canonicalKey = nil;
  BOOL isTypingKey = NO;
  NSString *typingText = nil;
  if ([normalized isEqualToString:@"home"]
      || [normalized isEqualToString:@"volumeup"]
      || [normalized isEqualToString:@"volumedown"]
      || [normalized isEqualToString:@"action"]
      || [normalized isEqualToString:@"camera"]) {
    canonicalKey = normalized;
  } else if ([normalized isEqualToString:@"lock"] || [normalized isEqualToString:@"power"]) {
    canonicalKey = @"lock";
  } else if ([normalized isEqualToString:@"unlock"]) {
    canonicalKey = @"unlock";
  } else if ([normalized isEqualToString:@"enter"] || [normalized isEqualToString:@"return"]) {
    canonicalKey = @"enter";
    isTypingKey = YES;
    typingText = FBInspectorKeyText((unichar)0x000A); // LF
  } else if ([normalized isEqualToString:@"delete"]
             || [normalized isEqualToString:@"del"]
             || [normalized isEqualToString:@"backspace"]) {
    canonicalKey = @"delete";
    isTypingKey = YES;
    typingText = FBInspectorKeyText((unichar)0x0008); // backspace
  } else if ([normalized isEqualToString:@"tab"]) {
    canonicalKey = @"tab";
    isTypingKey = YES;
    typingText = FBInspectorKeyText((unichar)0x0009); // tab
  } else if ([normalized isEqualToString:@"escape"]) {
    canonicalKey = @"escape";
    isTypingKey = YES;
    typingText = FBInspectorKeyText((unichar)0x001B); // escape
  }
  if (nil == canonicalKey) {
    return FBInspectorInvalidArgument([NSString stringWithFormat:@"Unsupported key '%@'. Supported keys: %@",
                                       rawKey, FBInspectorSupportedKeyNames]);
  }
  NSError *error = nil;
  if (isTypingKey) {
    XCUIApplication *application = FBInspectorTargetApplication();
    if (nil == application) {
      return FBInspectorUnknownError(@"Unable to determine the active application", nil);
    }
    XCUIElement *activeElement = application.fb_activeElement;
    if (nil == activeElement) {
      return FBInspectorElementStateError(@"No focused text input was found. Tap a text field first.");
    }
    FBWaitForHittableKey(application, FBInspectorKeyboardTimeout);
    if (![activeElement fb_typeText:typingText shouldClear:NO error:&error]) {
      return FBInspectorElementStateError(error.localizedDescription
        ?: [NSString stringWithFormat:@"Unable to send the '%@' key", canonicalKey]);
    }
    return [[FBInspectorJSONPayload alloc] initWithDictionary:@{
      @"ok": @YES,
      @"action": @"key",
      @"key": canonicalKey,
      @"kind": @"typing",
    }];
  }
  XCUIDevice *device = XCUIDevice.sharedDevice;
  if ([canonicalKey isEqualToString:@"lock"]) {
    if (![device fb_lockScreen:&error]) {
      return FBInspectorUnknownError(@"Unable to lock the device screen", error);
    }
  } else if ([canonicalKey isEqualToString:@"unlock"]) {
    if (![device fb_unlockScreen:&error]) {
      return FBInspectorUnknownError(@"Unable to unlock the device screen", error);
    }
  } else {
    if (![device fb_hasButton:canonicalKey]) {
      return FBInspectorInvalidArgument([NSString stringWithFormat:
        @"The '%@' hardware button is not available on this device. Supported keys: %@",
        canonicalKey, FBInspectorSupportedKeyNames]);
    }
    if (![device fb_pressButton:canonicalKey forDuration:nil error:&error]) {
      return FBInspectorUnknownError([NSString stringWithFormat:@"Unable to press the '%@' hardware button", canonicalKey],
                                     error);
    }
  }
  return [[FBInspectorJSONPayload alloc] initWithDictionary:@{
    @"ok": @YES,
    @"action": @"key",
    @"key": canonicalKey,
    @"kind": @"button",
  }];
}

#endif

@end
