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
    if ([@"true" isEqualToString:node[@"isVisible"]]) {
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
    [[FBRoute GET:@"/inspector/"].withoutSession.standalone respondWithBlock:^id<FBResponsePayload>(FBRouteRequest *request) {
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
  NSDictionary *tree = [application fb_tree];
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

@end
