import 'dart:convert';
import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import '../../core/theme/app_theme.dart';
import '../../services/modules_api.dart';
import '../../widgets/nx_kit.dart';

class _Msg {
  final bool mine;
  final String text;
  final String? tipo;
  final List<Map> cifras;
  final String? simulacionId;
  final List<String> acciones;
  final bool requiereConfirmacion;
  final String? audioBase64;
  _Msg(
    this.mine,
    this.text, {
    this.tipo,
    this.cifras = const [],
    this.simulacionId,
    this.acciones = const [],
    this.requiereConfirmacion = false,
    this.audioBase64,
  });
}

/// Chat con el asistente financiero (RF-ASI-01 a 08). Las respuestas indican su tipo de contenido
/// (cálculo, estimación o educativo), permiten ver de dónde sale cada cifra y soportan voz y acciones rápidas.
class AssistantScreen extends StatefulWidget {
  const AssistantScreen({super.key});

  @override
  State<AssistantScreen> createState() => _AssistantScreenState();
}

class _AssistantScreenState extends State<AssistantScreen> {
  final _api = ModulesApi();
  final _input = TextEditingController();
  final _scroll = ScrollController();
  final List<_Msg> _msgs = [];
  final Set<String> _savedSimulations = {};
  String? _conversationId;
  bool _sending = false;
  bool _needsConsent = false;
  String? _pendingQuestion;

  static const _suggestions = ['¿Cuánto tengo?', '¿Cuánto gasté este mes?', '¿Puedo gastar 5,000 en ropa?', '¿Cómo voy con mis presupuestos?'];

  Future<void> _send([String? preset]) async {
    final text = (preset ?? _input.text).trim();
    if (text.isEmpty || _sending) return;
    _input.clear();
    setState(() {
      _msgs.add(_Msg(true, text));
      _sending = true;
    });
    _toBottom();
    try {
      final r = await _api.ask(text, conversacionId: _conversationId);
      _appendAssistantReply(r);
    } catch (e) {
      _handleAskError(e, text);
    } finally {
      if (mounted) setState(() => _sending = false);
      _toBottom();
    }
  }

  Future<void> _sendVoiceAudio() async {
    if (_sending) return;
    final files = await FilePicker.pickFiles(
      type: FileType.custom,
      allowedExtensions: ['mp3', 'wav', 'm4a', 'ogg', 'webm'],
    );
    if (files.isEmpty) return;
    final f = files.first;
    final bytes = await f.readAsBytes();
    if (bytes.isEmpty) return;

    setState(() => _sending = true);
    try {
      final r = await _api.askVoice(
        base64Encode(bytes),
        f.name,
        conversacionId: _conversationId,
        responderConAudio: false,
      );
      final transcript = (r['transcripcion'] as String?)?.trim() ?? '';
      if (transcript.isNotEmpty) {
        setState(() => _msgs.add(_Msg(true, '🎤 $transcript')));
      }
      _appendAssistantReply(r);
    } catch (e) {
      _handleAskError(e, null);
    } finally {
      if (mounted) setState(() => _sending = false);
      _toBottom();
    }
  }

  void _appendAssistantReply(Json r) {
    _conversationId = r['conversacion_id'] as String?;
    final resp = r['respuesta'] as Map;
    final accionesRaw = (resp['acciones_sugeridas'] as List? ?? const []).map((e) => '$e').toList();
    setState(() => _msgs.add(_Msg(
          false,
          resp['contenido'] as String,
          tipo: resp['tipo_contenido'] as String?,
          cifras: (resp['cifras'] as List? ?? const []).cast<Map>(),
          simulacionId: resp['simulacion_id'] as String?,
          acciones: accionesRaw,
          requiereConfirmacion: resp['requiere_confirmacion'] == true,
          audioBase64: r['audio_base64'] as String?,
        )));
  }

  void _handleAskError(Object e, String? text) {
    final msg = errText(e);
    if (msg.contains('consentimiento')) {
      setState(() {
        _needsConsent = true;
        _pendingQuestion = text;
        if (text != null && _msgs.isNotEmpty && _msgs.last.mine) _msgs.removeLast();
      });
    } else {
      setState(() => _msgs.add(_Msg(false, msg)));
    }
  }

  void _toBottom() => WidgetsBinding.instance.addPostFrameCallback((_) {
        if (_scroll.hasClients) _scroll.animateTo(_scroll.position.maxScrollExtent + 120, duration: const Duration(milliseconds: 250), curve: Curves.easeOut);
      });

  Future<void> _grantConsent() async {
    await _api.setAiConsent(true);
    final pending = _pendingQuestion;
    setState(() {
      _needsConsent = false;
      _pendingQuestion = null;
    });
    if (pending != null) await _send(pending);
  }

  Future<void> _runSuggestedAction(String action, _Msg m) async {
    if (action == 'Guardar simulación' && m.simulacionId != null) {
      try {
        await _api.saveSimulation(m.simulacionId!);
        if (!mounted) return;
        setState(() => _savedSimulations.add(m.simulacionId!));
        toast(context, 'Simulación guardada en tu historial');
      } catch (e) {
        if (mounted) toast(context, errText(e), error: true);
      }
      return;
    }
    if (action == 'Ver supuestos') {
      showNxSheet<void>(
        context,
        title: 'Supuestos del cálculo',
        builder: (ctx) => Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(
            'Las cifras provienen del motor financiero de NexoFin usando tus saldos reales, transacciones recientes, recurrencias activas y cuotas de deudas registradas.',
            style: TextStyle(color: ctx.nx.muted, height: 1.4),
          ),
          const SizedBox(height: 12),
          for (final c in m.cifras)
            Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: Text('• ${c['etiqueta']}: ${c['origen']}', style: TextStyle(color: ctx.nx.text, fontSize: 13)),
            ),
        ]),
      );
    }
  }

  Widget _label(BuildContext context, String? tipo) {
    if (tipo == null) return const SizedBox.shrink();
    final (text, color) = switch (tipo) {
      'calculo' => ('Cálculo con tus datos', context.nx.positive),
      'estimacion' => ('Estimación', context.nx.warning),
      _ => ('Contenido educativo', context.nx.accent),
    };
    return Padding(padding: const EdgeInsets.only(bottom: 6), child: NxChip(text, color: color));
  }

  @override
  Widget build(BuildContext context) {
    return NxPage(
      title: 'Asistente financiero',
      actions: [
        IconButton(
          tooltip: 'Nueva conversación',
          icon: const Icon(Icons.add_comment_outlined),
          onPressed: () => setState(() {
            _msgs.clear();
            _conversationId = null;
          }),
        ),
      ],
      body: _needsConsent
          ? Padding(
              padding: const EdgeInsets.all(24),
              child: NxEmpty(
                icon: Icons.privacy_tip_outlined,
                title: 'Antes de empezar',
                message:
                    'El asistente conecta a través del servidor de NexoFin con el servicio de IA para interpretar tus preguntas, analizar recibos o transcribir notas de voz. Solo se envían tus consultas y los resúmenes financieros necesarios, nunca tu contraseña. Las cifras siempre las calcula NexoFin con tus datos. Puedes revocar el permiso cuando quieras en Seguridad y privacidad.',
                action: ElevatedButton(onPressed: _grantConsent, child: const Text('Aceptar y continuar')),
              ),
            )
          : Column(
              children: [
                Expanded(
                  child: _msgs.isEmpty
                      ? ListView(
                          padding: const EdgeInsets.all(16),
                          children: [
                            const SizedBox(height: 24),
                            Icon(Icons.auto_awesome, size: 40, color: context.nx.accent),
                            const SizedBox(height: 12),
                            Text('Pregúntame sobre tus finanzas', textAlign: TextAlign.center, style: TextStyle(fontSize: 18, fontWeight: FontWeight.w800, color: context.nx.text)),
                            const SizedBox(height: 6),
                            Text('Solo consulto y simulo; no cambio tus datos sin tu confirmación.', textAlign: TextAlign.center, style: TextStyle(color: context.nx.muted)),
                            const SizedBox(height: 16),
                            Wrap(spacing: 8, runSpacing: 8, alignment: WrapAlignment.center, children: [
                              for (final s in _suggestions) ActionChip(label: Text(s), onPressed: () => _send(s)),
                            ]),
                          ],
                        )
                      : ListView.builder(
                          controller: _scroll,
                          padding: const EdgeInsets.all(16),
                          itemCount: _msgs.length + (_sending ? 1 : 0),
                          itemBuilder: (context, i) {
                            if (i >= _msgs.length) return const Padding(padding: EdgeInsets.all(8), child: Align(alignment: Alignment.centerLeft, child: SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2))));
                            final m = _msgs[i];
                            final isLast = i == _msgs.length - 1;
                            return Align(
                              alignment: m.mine ? Alignment.centerRight : Alignment.centerLeft,
                              child: Container(
                                margin: const EdgeInsets.only(bottom: 10),
                                padding: const EdgeInsets.all(12),
                                constraints: BoxConstraints(maxWidth: MediaQuery.of(context).size.width * 0.86),
                                decoration: BoxDecoration(
                                  color: m.mine ? AppTheme.emeraldPrimary : context.nx.card,
                                  borderRadius: BorderRadius.circular(16),
                                  border: m.mine ? null : Border.all(color: context.nx.border),
                                ),
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    if (!m.mine) _label(context, m.tipo),
                                    Text(m.text, style: TextStyle(color: m.mine ? Colors.white : context.nx.text, height: 1.35)),
                                    if (!m.mine && isLast && m.requiereConfirmacion) ...[
                                      const SizedBox(height: 10),
                                      Wrap(spacing: 8, children: [
                                        ElevatedButton.icon(
                                          onPressed: _sending ? null : () => _send('sí'),
                                          icon: const Icon(Icons.check, size: 16),
                                          label: const Text('Confirmar'),
                                        ),
                                        OutlinedButton(
                                          onPressed: _sending ? null : () => _send('no'),
                                          child: const Text('Cancelar'),
                                        ),
                                      ]),
                                    ],
                                    if (!m.mine && m.acciones.isNotEmpty) ...[
                                      const SizedBox(height: 8),
                                      Wrap(
                                        spacing: 8,
                                        runSpacing: 6,
                                        children: [
                                          for (final act in m.acciones)
                                            ActionChip(
                                              label: Text(
                                                act == 'Guardar simulación' && m.simulacionId != null && _savedSimulations.contains(m.simulacionId)
                                                    ? 'Simulación guardada'
                                                    : act,
                                                style: const TextStyle(fontSize: 12),
                                              ),
                                              onPressed: (act == 'Guardar simulación' && m.simulacionId != null && _savedSimulations.contains(m.simulacionId))
                                                  ? null
                                                  : () => _runSuggestedAction(act, m),
                                            ),
                                        ],
                                      ),
                                    ],
                                    if (!m.mine && m.cifras.isNotEmpty)
                                      NxExpander(
                                        title: 'Ver detalle del cálculo',
                                        children: [
                                          for (final c in m.cifras)
                                            Padding(
                                              padding: const EdgeInsets.only(bottom: 8),
                                              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                                                Text('${c['etiqueta']}: ${c['valor'] is num ? rd(c['valor'] as num) : c['valor']}', style: TextStyle(fontWeight: FontWeight.w700, color: context.nx.text, fontSize: 13)),
                                                Text('Origen: ${c['origen']}', style: TextStyle(fontSize: 12, color: context.nx.muted)),
                                              ]),
                                            ),
                                        ],
                                      ),
                                  ],
                                ),
                              ),
                            );
                          },
                        ),
                ),
                SafeArea(
                  top: false,
                  child: Padding(
                    padding: const EdgeInsets.fromLTRB(12, 4, 12, 8),
                    child: Row(children: [
                      IconButton(
                        tooltip: 'Enviar nota de voz / audio',
                        onPressed: _sending ? null : _sendVoiceAudio,
                        icon: Icon(Icons.mic_none_rounded, color: context.nx.accent),
                      ),
                      Expanded(
                        child: TextField(
                          controller: _input,
                          textInputAction: TextInputAction.send,
                          onSubmitted: (_) => _send(),
                          maxLength: 1000,
                          decoration: const InputDecoration(hintText: 'Escribe tu pregunta…', counterText: ''),
                        ),
                      ),
                      const SizedBox(width: 8),
                      IconButton.filled(
                        tooltip: 'Enviar',
                        style: IconButton.styleFrom(backgroundColor: AppTheme.emeraldPrimary),
                        onPressed: _sending ? null : () => _send(),
                        icon: const Icon(Icons.send_rounded, color: Colors.white),
                      ),
                    ]),
                  ),
                ),
              ],
            ),
    );
  }
}
