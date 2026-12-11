class AppConstants {
  static const String appName = 'NexoFin AI';
  static const String appTagline = 'Gestión Financiera Inteligente y Determinística';
  static const String configuredBaseUrl = String.fromEnvironment('NEXOFIN_API_BASE_URL');

  // Storage keys
  static const String tokenKey = 'nexofin_auth_token';
  static const String userKey = 'nexofin_user_data';
  static const String baseUrlKey = 'nexofin_custom_base_url';

  // Default server URL (producción)
  // Se puede sobreescribir con --dart-define=NEXOFIN_API_BASE_URL=... o desde el engranaje en Login.
  static const String productionBaseUrl = 'https://nexofinai.bradezrd.com/api/v1';

  static String get defaultBaseUrl {
    if (configuredBaseUrl.isNotEmpty) return configuredBaseUrl;
    return productionBaseUrl;
  }

  // Currency
  static const String defaultCurrency = 'DOP';
  static const String currencySymbol = r'RD$';
}
